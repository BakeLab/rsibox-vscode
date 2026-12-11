import { randomBytes } from 'node:crypto';
import { writeAll } from './fileWrites';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  resolveOrigin,
  RsiboxAPIError,
  RsiboxClient,
  type MeResponse,
  type RsiboxClientOptions,
  type SandboxResponse,
} from '@rsibox/sdk';
import {
  CODE_PREPARE_TIMEOUT_S,
  CODE_READY_WAIT_MS,
  CODE_REMOTE_SCRIPT,
  CODE_SERVE_TIMEOUT_S,
  JUPYTER_BOOTSTRAP_TIMEOUT_S,
  JUPYTER_REMOTE_SCRIPT,
  JUPYTER_TUNNEL_POLL_MS,
  JUPYTER_TUNNEL_WAIT_MS,
} from './guestScripts';
import {
  buildCodeEditorLink,
  buildCreateSandboxRequest,
  buildJupyterCreateSandboxRequest,
  buildJupyterEndpointUrls,
  classifySdkError,
  computeCodeTunnelName,
  isCodeBannerLine,
  isCodeTunnelReady,
  isPendingBoxState,
  isTerminalBoxState,
  isValidProjectSlug,
  mapLifecycleEvents,
  mapProjectList,
  mapProjectOffers,
  mapSandbox,
  mapSandboxList,
  parseCodePrepareOutput,
  parseCodeReadyLine,
  parseDeviceAuthPrompt,
  parseJupyterReadyOutput,
  redactSecrets,
  stripCodeLogPrefix,
  validateJupyterPort,
  validateJupyterWorkspace,
  type CodeTunnelLink,
  type CodeTunnelStatus,
  type CreateBoxInput,
  type DeviceAuthPrompt,
  type JupyterConnectionInfo,
  type JupyterStartOptions,
  type PackageSetName,
  type RsiboxBox,
  type RsiboxErrorKind,
  type RsiboxLifecycleEventsResult,
  type RsiboxProject,
  type RsiboxProjectOffers,
} from './parsers';

export type { JupyterConnectionInfo, JupyterStartOptions };

export class RsiboxClientError extends Error {
  readonly kind: RsiboxErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;

  constructor(
    kind: RsiboxErrorKind,
    message: string,
    options?: { status?: number; code?: string; requestId?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'RsiboxClientError';
    this.kind = kind;
    this.status = options?.status;
    this.code = options?.code;
    this.requestId = options?.requestId;
  }
}

export interface CodeTunnelCallbacks {
  onLine?: (line: string) => void;
  onDeviceAuth?: (prompt: DeviceAuthPrompt) => void;
  signal?: AbortSignal;
}

export interface JupyterStartCallbacks {
  onLine?: (line: string) => void;
  signal?: AbortSignal;
}

export interface RsiboxSdkClientOptions {
  getApiUrl: () => string | undefined;
  getApiKey: () => Promise<string | undefined>;
  getProject: () => string | undefined;
  setProject: (slug: string | undefined) => Promise<void>;
  log: (line: string) => void;
  fetch?: typeof globalThis.fetch;
  clientFactory?: (opts: RsiboxClientOptions) => RsiboxClient;
  tunnelPollIntervalMs?: number;
  tunnelWaitTimeoutMs?: number;
  codeReadyTimeoutMs?: number;
}

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError');
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export class RsiboxSdkClient {
  private readonly opts: RsiboxSdkClientOptions;
  private cachedClient: RsiboxClient | null = null;
  private clientGeneration = 0;
  private readonly tunnelPollIntervalMs: number;
  private readonly tunnelWaitTimeoutMs: number;
  private readonly codeReadyTimeoutMs: number;

  constructor(opts: RsiboxSdkClientOptions) {
    this.opts = opts;
    this.tunnelPollIntervalMs = opts.tunnelPollIntervalMs ?? JUPYTER_TUNNEL_POLL_MS;
    this.tunnelWaitTimeoutMs = opts.tunnelWaitTimeoutMs ?? JUPYTER_TUNNEL_WAIT_MS;
    this.codeReadyTimeoutMs = opts.codeReadyTimeoutMs ?? CODE_READY_WAIT_MS;
  }

  resetClient(): void {
    this.cachedClient = null;
    this.clientGeneration += 1;
  }

  private createSdkClient(overrides?: Partial<RsiboxClientOptions>): RsiboxClient {
    const baseUrl = this.opts.getApiUrl()?.trim() || undefined;
    const project = this.opts.getProject()?.trim() || undefined;
    const clientOpts: RsiboxClientOptions = {
      ...(baseUrl ? { baseUrl } : {}),
      ...(project ? { project } : {}),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...overrides,
    };
    return this.opts.clientFactory
      ? this.opts.clientFactory(clientOpts)
      : new RsiboxClient(clientOpts);
  }

  private async getClient(): Promise<RsiboxClient> {
    if (this.cachedClient) {
      return this.cachedClient;
    }
    // resetClient() may run (sign-out, key change, project switch) while the API key is
    // being read; never cache a client built from credentials that were reset meanwhile.
    const generation = this.clientGeneration;
    const apiKey = (await this.opts.getApiKey())?.trim() || undefined;
    if (generation !== this.clientGeneration) {
      throw new RsiboxClientError('CANCELLED', 'Session changed while reading credentials. Retry the operation.');
    }
    const client = this.createSdkClient(apiKey ? { apiKey } : undefined);
    this.cachedClient = client;
    return client;
  }

  private wrapError(err: unknown, signal?: AbortSignal): RsiboxClientError {
    if (err instanceof RsiboxClientError) {
      if (err.kind === 'NOT_AUTHENTICATED') {
        this.resetClient();
      }
      return err;
    }
    const kind = classifySdkError(err, Boolean(signal?.aborted));
    if (kind === 'NOT_AUTHENTICATED') {
      this.resetClient();
    }
    if (kind === 'CANCELLED') {
      return new RsiboxClientError('CANCELLED', 'Operation cancelled.', { cause: err });
    }
    if (err instanceof RsiboxAPIError) {
      const msg = redactSecrets(err.detail || err.message || 'RSIBox API request failed.');
      return new RsiboxClientError(kind, msg, {
        status: err.status,
        code: err.code,
        requestId: err.requestId,
        cause: err,
      });
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    return new RsiboxClientError(kind, redactSecrets(rawMsg || 'RSIBox request failed.'), {
      cause: err,
    });
  }

  async verifyApiKey(apiKey: string, signal?: AbortSignal): Promise<MeResponse> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      throw new RsiboxClientError('NOT_AUTHENTICATED', 'API key cannot be empty.');
    }
    try {
      const client = this.createSdkClient({ apiKey: trimmed, project: undefined });
      return await client.getMe(signal);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async getMe(signal?: AbortSignal): Promise<MeResponse> {
    try {
      const client = await this.getClient();
      return await client.getMe(signal);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async listProjects(signal?: AbortSignal): Promise<RsiboxProject[]> {
    try {
      const client = await this.getClient();
      const res = await client.listProjects(signal);
      return mapProjectList(res);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async useProject(slug: string): Promise<void> {
    const trimmed = slug.trim();
    if (!isValidProjectSlug(trimmed)) {
      throw new RsiboxClientError('API_ERROR', `Invalid project slug "${slug}".`);
    }
    this.opts.log(`[sdk] Switching active project to "${trimmed}"`);
    await this.opts.setProject(trimmed);
    this.resetClient();
  }

  async getProjectOffers(slug?: string, signal?: AbortSignal): Promise<RsiboxProjectOffers> {
    try {
      const client = await this.getClient();
      let resolvedSlug = slug?.trim() || this.opts.getProject()?.trim() || process.env.RSIBOX_PROJECT?.trim() || '';
      if (!resolvedSlug) {
        const projects = mapProjectList(await client.listProjects(signal));
        const fallback = projects.find((p) => p.slug === 'default') ?? projects[0];
        if (!fallback) {
          throw new RsiboxClientError('API_ERROR', 'No projects accessible to this credential.');
        }
        resolvedSlug = fallback.slug;
      }
      const res = await client.getProjectOffers(resolvedSlug, signal);
      return mapProjectOffers(res);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async listBoxes(signal?: AbortSignal): Promise<RsiboxBox[]> {
    try {
      const client = await this.getClient();
      const res = await client.listSandboxes({ limit: 200 }, signal);
      return mapSandboxList(res);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async getBoxRaw(boxId: string, signal?: AbortSignal): Promise<string> {
    try {
      const client = await this.getClient();
      const sandbox = await client.getSandbox(boxId, signal);
      return JSON.stringify(sandbox, null, 2);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async getBoxEvents(boxId: string, signal?: AbortSignal): Promise<RsiboxLifecycleEventsResult> {
    try {
      const client = await this.getClient();
      const res = await client.getSandboxEvents(boxId, undefined, signal);
      return mapLifecycleEvents(res);
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async stopBox(boxId: string, signal?: AbortSignal): Promise<string> {
    this.opts.log(`[sdk] Stopping Box ${boxId}`);
    try {
      const client = await this.getClient();
      const res = await client.stopSandbox(boxId, signal);
      const summary = `Stopped ${res.sandbox_id} (${res.state})`;
      this.opts.log(`[sdk] ${summary}`);
      return summary;
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  private async waitUntilRunning(
    client: RsiboxClient,
    initial: SandboxResponse,
    onProgress?: (line: string) => void,
    signal?: AbortSignal,
    timeoutMs = 300_000,
  ): Promise<SandboxResponse> {
    const deadline = Date.now() + timeoutMs;
    let current = initial;
    let lastReportedState = current.state;

    while (true) {
      if (current.state === 'running') {
        return current;
      }
      if (isTerminalBoxState(current.state)) {
        const detail = [current.state_reason_code, current.state_reason].filter(Boolean).join(' ');
        throw new RsiboxClientError(
          'API_ERROR',
          `Box ${current.id} entered terminal state "${current.state}"${detail ? `: ${detail}` : ''}`,
        );
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new RsiboxClientError(
          'API_ERROR',
          `Box ${current.id} did not reach running within ${Math.round(timeoutMs / 1000)}s (last state: ${current.state}).`,
        );
      }
      current = await client.waitSandbox(
        current.id,
        current.state,
        Math.min(25, Math.max(0.1, remainingMs / 1000)),
        signal,
      );
      if (current.state !== lastReportedState) {
        lastReportedState = current.state;
        const msg = `Box ${current.id}: ${current.state}`;
        this.opts.log(`[sdk] ${msg}`);
        onProgress?.(msg);
      }
    }
  }

  async createBox(
    input: CreateBoxInput,
    onProgress?: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      const client = await this.getClient();
      const req = buildCreateSandboxRequest(input);
      this.opts.log(`[sdk] Creating Box${req.name ? ` "${req.name}"` : ''}`);
      onProgress?.('Submitting create request…');
      const created = await client.createSandbox(req, { signal });
      const acceptedMsg = `Box ${created.id} (${created.state}) — waiting until running…`;
      this.opts.log(`[sdk] ${acceptedMsg}`);
      onProgress?.(acceptedMsg);
      const ready = await this.waitUntilRunning(client, created, onProgress, signal);
      this.opts.log(`[sdk] Box ${ready.id} is running.`);
      return ready.id;
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  private async resolveJupyterTunnel(
    client: RsiboxClient,
    initial: SandboxResponse,
    port: number,
    signal?: AbortSignal,
  ): Promise<{ tunnel: NonNullable<SandboxResponse['tunnels']>[number]; box: SandboxResponse }> {
    const findTunnel = (box: SandboxResponse) =>
      box.tunnels?.find((t) => t.port === port);

    let box = initial;
    const immediate = findTunnel(box);
    if (immediate) {
      return { tunnel: immediate, box };
    }

    const configuredPorts = box.spec.ingress?.ports ?? [];
    if (!configuredPorts.includes(port)) {
      throw new RsiboxClientError(
        'API_ERROR',
        `Box ${box.id} does not expose ingress port ${port}; create a new Jupyter sandbox to enable HTTPS ingress.`,
      );
    }

    const deadline = Date.now() + this.tunnelWaitTimeoutMs;
    while (Date.now() < deadline) {
      await sleep(this.tunnelPollIntervalMs, signal);
      box = await client.getSandbox(box.id, signal);
      if (box.state !== 'running') {
        throw new RsiboxClientError(
          'API_ERROR',
          `Box ${box.id} is ${box.state}; Jupyter requires a running Box.`,
        );
      }
      const found = findTunnel(box);
      if (found) {
        return { tunnel: found, box };
      }
    }

    throw new RsiboxClientError(
      'API_ERROR',
      `Box ${box.id} configures ingress port ${port}, but its tunnel hostname is not available yet; retry shortly.`,
    );
  }

  async startJupyter(
    boxId?: string,
    opts?: JupyterStartOptions,
    callbacks?: JupyterStartCallbacks,
  ): Promise<JupyterConnectionInfo> {
    const signal = callbacks?.signal;
    const reportLine = (line: string) => {
      const clean = line.trim();
      if (!clean) {
        return;
      }
      const safe = redactSecrets(clean);
      this.opts.log(safe);
      callbacks?.onLine?.(safe);
    };

    try {
      const port = validateJupyterPort(opts?.port);
      const workspace = validateJupyterWorkspace(opts?.workspace);
      const installMode = opts?.noInstall ? 'no-install' : 'auto';
      const client = await this.getClient();

      const created = !boxId?.trim();
      let box: SandboxResponse;
      if (created) {
        const req = buildJupyterCreateSandboxRequest(opts, port);
        reportLine('Submitting Jupyter sandbox create request…');
        const submitted = await client.createSandbox(req, { signal });
        reportLine(`Box ${submitted.id} (${submitted.state}) — waiting until running…`);
        box = await this.waitUntilRunning(client, submitted, reportLine, signal);
      } else {
        const id = boxId?.trim() ?? '';
        reportLine(`Connecting to Box ${id}…`);
        box = await client.getSandbox(id, signal);
        if (isPendingBoxState(box.state)) {
          reportLine(`Waiting for Box ${box.id} (${box.state})…`);
          box = await this.waitUntilRunning(client, box, reportLine, signal);
        }
      }

      if (box.state !== 'running') {
        throw new RsiboxClientError(
          'API_ERROR',
          `Box ${box.id} is ${box.state}; Jupyter requires a running Box.`,
        );
      }
      // Normalise through mapSandbox: the API may report runtimes/fields newer than the SDK types.
      const boxInfo = mapSandbox(box);
      if (boxInfo.runtime !== 'sandbox-vm') {
        throw new RsiboxClientError('API_ERROR', 'Jupyter requires a Linux sandbox-vm Box.');
      }
      if (boxInfo.network !== 'gateway') {
        throw new RsiboxClientError(
          'API_ERROR',
          'Jupyter requires gateway networking for TLS ingress.',
        );
      }

      const resolved = await this.resolveJupyterTunnel(client, box, port, signal);
      box = resolved.box;
      const { url, wsUrl } = buildJupyterEndpointUrls(resolved.tunnel);

      reportLine('Preparing Jupyter server…');
      let stderrBuf = '';
      const execResult = await client.runCommand(
        box.id,
        {
          cmd: ['sh', '-c', JUPYTER_REMOTE_SCRIPT, 'rsibox-jupyter', String(port), workspace, installMode],
          user: 'root',
          cwd: '/',
          env: { HOME: '/root', NO_COLOR: '1' },
          timeout_s: JUPYTER_BOOTSTRAP_TIMEOUT_S,
        },
        {
          signal,
          onStderr: (chunk) => {
            const lines = (stderrBuf + chunk).split(/\r?\n/);
            stderrBuf = lines.pop() ?? '';
            lines.forEach(reportLine);
          },
        },
      );
      if (stderrBuf) {
        reportLine(stderrBuf);
      }

      if (execResult.exitCode !== null && execResult.exitCode !== 0) {
        const detail = redactSecrets(execResult.stderr.trim());
        throw new RsiboxClientError(
          'API_ERROR',
          detail
            ? `Jupyter bootstrap exited with code ${execResult.exitCode}: ${detail}`
            : `Jupyter bootstrap exited with code ${execResult.exitCode}.`,
        );
      }

      const ready = parseJupyterReadyOutput(execResult.stdout);
      const region = box.region?.trim() || undefined;
      this.opts.log(
        `Jupyter server ready: box=${box.id} url=${url} port=${port}${region ? ` region=${region}` : ''}${ready.reused ? ' (reused)' : ''}`,
      );

      return {
        boxId: box.id,
        url,
        wsUrl,
        token: ready.token,
        tunnelHost: resolved.tunnel.host,
        port,
        ...(region ? { region } : {}),
        workspace,
        created,
      };
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async openCodeTunnel(boxId: string, callbacks?: CodeTunnelCallbacks): Promise<CodeTunnelLink> {
    const signal = callbacks?.signal;
    const reportLine = (line: string) => {
      const clean = line.trim();
      if (!clean) {
        return;
      }
      const safe = redactSecrets(clean);
      this.opts.log(safe);
      callbacks?.onLine?.(safe);
    };

    try {
      const client = await this.getClient();
      let box = await client.getSandbox(boxId, signal);
      if (isPendingBoxState(box.state)) {
        reportLine(`Waiting for Box ${box.id} (${box.state})…`);
        box = await this.waitUntilRunning(client, box, reportLine, signal);
      }

      if (box.state !== 'running') {
        throw new RsiboxClientError(
          'API_ERROR',
          `Box ${box.id} is ${box.state}; VS Code requires a running Box.`,
        );
      }
      const boxInfo = mapSandbox(box);
      if (boxInfo.runtime !== 'sandbox-vm') {
        throw new RsiboxClientError('API_ERROR', 'VS Code requires a Linux sandbox-vm Box.');
      }
      const allowedHosts = boxInfo.allowedHosts ?? [];
      if (boxInfo.network !== 'gateway' || (allowedHosts.length > 0 && !allowedHosts.includes('*'))) {
        throw new RsiboxClientError(
          'API_ERROR',
          'VS Code requires unrestricted gateway networking.',
        );
      }

      // Phase 1: install / check VS Code CLI and existing tunnel status
      reportLine('Preparing VS Code…');
      let prepErrBuf = '';
      const prep = await client.runCommand(
        box.id,
        {
          cmd: ['python3', '-u', '-c', CODE_REMOTE_SCRIPT, 'prepare'],
          user: 'root',
          cwd: '/',
          env: { HOME: '/root', NO_COLOR: '1', VSCODE_CLI_USE_FILE_KEYCHAIN: '1' },
          timeout_s: CODE_PREPARE_TIMEOUT_S,
        },
        {
          signal,
          onStderr: (chunk) => {
            const lines = (prepErrBuf + chunk).split(/\r?\n/);
            prepErrBuf = lines.pop() ?? '';
            lines.forEach(reportLine);
          },
        },
      );
      if (prepErrBuf) {
        reportLine(prepErrBuf);
      }
      if (prep.exitCode !== null && prep.exitCode !== 0) {
        const detail = redactSecrets(prep.stderr.trim());
        throw new RsiboxClientError(
          'API_ERROR',
          detail
            ? `VS Code installation check exited with code ${prep.exitCode}: ${detail}`
            : `VS Code installation check exited with code ${prep.exitCode}.`,
        );
      }

      const prepared = parseCodePrepareOutput(prep.stdout);
      reportLine('✓ VS Code installed');

      if (prepared.tunnel && isCodeTunnelReady(prepared.tunnel)) {
        return buildCodeEditorLink(prepared.tunnel.name);
      }
      if (prepared.tunnel && prepared.tunnel.has_editor_link === false) {
        throw new RsiboxClientError(
          'API_ERROR',
          'The existing tunnel does not serve an editor; stop that tunnel inside the Box before retrying.',
        );
      }

      // Phase 2: start tunnel and stream until RSIBOX_CODE_READY is emitted
      const origin = resolveOrigin(this.opts.getApiUrl()?.trim() || undefined);
      const tunnelName = computeCodeTunnelName(origin, this.opts.getProject(), box.id);
      reportLine('Connecting to VS Code… It may take some time');

      const readyAc = new AbortController();
      const timeoutSignal = AbortSignal.timeout(this.codeReadyTimeoutMs);
      const signals: AbortSignal[] = [readyAc.signal, timeoutSignal];
      if (signal) {
        signals.push(signal);
      }
      const combinedSignal = AbortSignal.any(signals);

      // Written from the streaming callbacks below. A holder object (rather than `let`
      // locals) keeps TypeScript from narrowing these to their initial null across the
      // awaited runCommand(), which previously forced unchecked `as` casts.
      const outcome: { ready: CodeTunnelStatus | null; parseError: Error | null } = {
        ready: null,
        parseError: null,
      };
      let stdoutBuf = '';
      let stderrBuf = '';
      let authWindow = '';
      let lastNotifiedCode = '';

      const handleStdoutLine = (rawLine: string) => {
        const line = rawLine.replace(/\r$/, '');
        if (!line) {
          return;
        }
        try {
          const parsedReady = parseCodeReadyLine(line);
          if (parsedReady) {
            outcome.ready = parsedReady;
            readyAc.abort();
            return;
          }
        } catch (err) {
          outcome.parseError = err instanceof Error ? err : new Error(String(err));
          readyAc.abort();
          return;
        }

        const stripped = stripCodeLogPrefix(line);
        const displayText = stripped.text.trim();
        if (!displayText) {
          return;
        }

        authWindow = `${authWindow}\n${displayText}`.slice(-4096);
        const authPrompt = parseDeviceAuthPrompt(authWindow);
        if (authPrompt && authPrompt.userCode !== lastNotifiedCode) {
          lastNotifiedCode = authPrompt.userCode;
          reportLine(`Open ${authPrompt.verificationUri}`);
          reportLine(`Enter code: ${authPrompt.userCode}`);
          callbacks?.onDeviceAuth?.(authPrompt);
          if (authPrompt.verificationUri === 'https://github.com/login/device') {
            reportLine('Waiting for GitHub authorization… It may take some time');
          } else {
            reportLine('Waiting for authorization… It may take some time');
          }
          return;
        }

        if (displayText.startsWith('Creating tunnel with the name:')) {
          reportLine('Connecting to VS Code… It may take some time');
          return;
        }
        if (stripped.level === 'warn' || stripped.level === 'error') {
          reportLine(`${stripped.level}: ${displayText}`);
          return;
        }
        if (isCodeBannerLine(displayText)) {
          return;
        }
        reportLine(displayText);
      };

      let serveResult: { exitCode: number | null; stderr: string } | null = null;
      try {
        serveResult = await client.runCommand(
          box.id,
          {
            cmd: ['python3', '-u', '-c', CODE_REMOTE_SCRIPT, 'serve', tunnelName],
            user: 'root',
            cwd: '/',
            env: { HOME: '/root', NO_COLOR: '1', VSCODE_CLI_USE_FILE_KEYCHAIN: '1' },
            timeout_s: CODE_SERVE_TIMEOUT_S,
          },
          {
            signal: combinedSignal,
            onStdout: (chunk) => {
              const lines = (stdoutBuf + chunk).split('\n');
              stdoutBuf = lines.pop() ?? '';
              for (const line of lines) {
                handleStdoutLine(line);
                if (outcome.ready || outcome.parseError) {
                  break;
                }
              }
            },
            onStderr: (chunk) => {
              const lines = (stderrBuf + chunk).split(/\r?\n/);
              stderrBuf = lines.pop() ?? '';
              lines.forEach(reportLine);
            },
          },
        );
      } catch (err) {
        if (signal?.aborted) {
          throw new RsiboxClientError('CANCELLED', 'Operation cancelled.', { cause: err });
        }
        if (outcome.parseError) {
          throw new RsiboxClientError('API_ERROR', outcome.parseError.message, {
            cause: outcome.parseError,
          });
        }
        if (outcome.ready) {
          return buildCodeEditorLink(outcome.ready.name);
        }
        if (timeoutSignal.aborted) {
          throw new RsiboxClientError(
            'API_ERROR',
            'Timed out waiting for VS Code authorization or tunnel readiness.',
            { cause: err },
          );
        }
        throw err;
      }

      if (stderrBuf) {
        reportLine(stderrBuf);
      }
      if (stdoutBuf && !outcome.ready && !outcome.parseError) {
        handleStdoutLine(stdoutBuf);
      }

      if (signal?.aborted) {
        throw new RsiboxClientError('CANCELLED', 'Operation cancelled.');
      }
      if (outcome.parseError) {
        throw new RsiboxClientError('API_ERROR', outcome.parseError.message, {
          cause: outcome.parseError,
        });
      }
      if (outcome.ready) {
        return buildCodeEditorLink(outcome.ready.name);
      }
      if (serveResult.exitCode !== null && serveResult.exitCode !== 0) {
        const detail = redactSecrets(serveResult.stderr.trim());
        throw new RsiboxClientError(
          'API_ERROR',
          detail
            ? `VS Code tunnel exited with code ${serveResult.exitCode}: ${detail}`
            : `VS Code tunnel exited with code ${serveResult.exitCode}.`,
        );
      }
      throw new RsiboxClientError(
        'API_ERROR',
        'VS Code tunnel exited before confirming an editor connection.',
      );
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async installPackageSet(
    boxId: string,
    pkgSet: PackageSetName,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    this.opts.log(`[sdk] Installing package set "${pkgSet}" on Box ${boxId}`);
    try {
      const client = await this.getClient();
      const res = await client.packageSet(boxId, pkgSet, {
        signal,
        onStdout: (chunk) => {
          this.opts.log(chunk.replace(/\r?\n$/, ''));
          onOutput?.(chunk);
        },
        onStderr: (chunk) => {
          this.opts.log(chunk.replace(/\r?\n$/, ''));
          onOutput?.(chunk);
        },
      });
      if (res.exitCode !== null && res.exitCode !== 0) {
        throw new RsiboxClientError(
          'API_ERROR',
          `Package-set "${pkgSet}" exited with code ${res.exitCode}.`,
        );
      }
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async uploadFile(
    boxId: string,
    localPath: string,
    remotePath: string,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    this.opts.log(`[sdk] Uploading ${localPath} -> ${boxId}:${remotePath}`);
    try {
      const client = await this.getClient();
      const [data, stat] = await Promise.all([fs.readFile(localPath), fs.stat(localPath)]);
      const receipt = await client.uploadFile(boxId, remotePath, data, {
        mode: stat.mode & 0o777,
        filename: path.basename(localPath),
        signal,
      });
      const summary = `Uploaded ${remotePath} (${formatBytes(receipt.size)}, sha256 ${receipt.sha256.slice(0, 12)}…)`;
      this.opts.log(`[sdk] ${summary}`);
      onOutput?.(`${summary}\n`);
      return summary;
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  async downloadFile(
    boxId: string,
    remotePath: string,
    localPath: string,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    this.opts.log(`[sdk] Downloading ${boxId}:${remotePath} -> ${localPath}`);
    const parentDir = path.dirname(localPath);
    const tmpPath = path.join(
      parentDir,
      `.${path.basename(localPath)}.rsibox-tmp-${randomBytes(6).toString('hex')}`,
    );
    let handle: fs.FileHandle | null = null;
    try {
      const client = await this.getClient();
      await fs.mkdir(parentDir, { recursive: true });
      const out = await fs.open(tmpPath, 'wx');
      handle = out;
      const result = await client.downloadFile(boxId, remotePath, {
        signal,
        onChunk: async (chunk) => {
          await writeAll(chunk, async (remaining) => (await out.write(remaining)).bytesWritten);
        },
      });
      await out.close();
      handle = null;
      await fs.rename(tmpPath, localPath);
      const summary = `Downloaded ${remotePath} (${formatBytes(result.size)}, sha256 ${result.sha256.slice(0, 12)}…)`;
      this.opts.log(`[sdk] ${summary}`);
      onOutput?.(`${summary}\n`);
      return summary;
    } catch (err) {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw this.wrapError(err, signal);
    }
  }

  async execCommand(
    boxId: string,
    command: string,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string }> {
    this.opts.log(`[sdk] Executing on ${boxId}: ${command}`);
    try {
      const client = await this.getClient();
      const res = await client.runCommand(
        boxId,
        {
          cmd: ['sh', '-lc', command],
          timeout_s: 3600,
        },
        {
          signal,
          onStdout: (chunk) => {
            this.opts.log(chunk.replace(/\r?\n$/, ''));
            onOutput?.(chunk);
          },
          onStderr: (chunk) => {
            this.opts.log(chunk.replace(/\r?\n$/, ''));
            onOutput?.(chunk);
          },
        },
      );
      if (res.exitCode !== null && res.exitCode !== 0) {
        throw new RsiboxClientError(
          'API_ERROR',
          `Command exited with code ${res.exitCode}.`,
        );
      }
      return { stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }
}
