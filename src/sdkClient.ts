import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { writeAll } from './fileWrites';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  resolveConfig,
  resolveOrigin,
  RsiboxAPIError,
  RsiboxClient,
  type MeResponse,
  type ResolvedConfig,
  type RsiboxClientOptions,
  type RunCommandResult,
  type SandboxResponse,
} from '@rsibox/sdk';
import {
  CODE_PREPARE_TIMEOUT_S,
  CODE_READY_WAIT_MS,
  CODE_REMOTE_SCRIPT,
  CODE_SERVE_TIMEOUT_S,
  JUPYTER_BOOTSTRAP_TIMEOUT_S,
  JUPYTER_REMOTE_SCRIPT,
} from './guestScripts';
import {
  buildCodeEditorLink,
  buildCreateSandboxRequest,
  buildJupyterCreateSandboxRequest,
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
  workspace?: string;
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
  onClientReset?: () => void;
  fetch?: typeof globalThis.fetch;
  clientFactory?: (opts: RsiboxClientOptions) => RsiboxClient;
  extensionPath?: string;
  cliBinary?: string;
  spawnProcess?: typeof spawnChild;
  codeReadyTimeoutMs?: number;
}

async function resolveBundledCliBinary(
  extensionPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  if (extensionPath === undefined || extensionPath.length === 0) {
    return undefined;
  }
  const binaryName = platform === 'win32' ? 'rsibox.exe' : 'rsibox';
  const candidate = path.join(extensionPath, 'bin', binaryName);
  try {
    await fs.access(candidate, platform === 'win32' ? fsConstants.R_OK : fsConstants.X_OK);
    return candidate;
  } catch {
    return undefined;
  }
}

interface PortForwardHandle {
  readonly url: string;
  check(): void;
  close(): Promise<void>;
}

const LOOPBACK_HTTP_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const P2P_CLI_START_TIMEOUT_MS = 25_000;

class CliUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUnsupportedError';
  }
}

function openP2PCliForward(
  cliBin: string,
  spawnFn: typeof spawnChild,
  boxId: string,
  port: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<PortForwardHandle> {
  return new Promise<PortForwardHandle>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const args = [
      'box',
      'port-forward',
      boxId,
      `0:${port}`,
      '--expose',
      '--transport',
      'auto',
      '--json',
      '--connect-timeout',
      '20s',
    ];
    let child: ChildProcess;
    try {
      child = spawnFn(cliBin, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let closed = false;
    let url = '';
    let bgError: Error | null = null;
    let stdoutBuf = '';
    const stderrLines: string[] = [];

    const closeChild = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      await new Promise<void>((done) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          done();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          done();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          done();
        }
      });
    };

    const failStart = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(startTimer);
      signal?.removeEventListener('abort', onAbort);
      void closeChild();
      reject(err);
    };

    const onAbort = () => failStart(abortReason(signal));
    signal?.addEventListener('abort', onAbort, { once: true });

    const startTimer = setTimeout(() => {
      failStart(new Error('Timed out connecting to sandbox.'));
    }, P2P_CLI_START_TIMEOUT_MS);

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && stderrLines.length < 32) {
          stderrLines.push(trimmed);
        }
      }
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) {
        return;
      }
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) {
        return;
      }
      const firstLine = stdoutBuf.slice(0, nl).trim();
      let parsed: unknown;
      try {
        parsed = JSON.parse(firstLine);
      } catch (err) {
        failStart(new Error(`Unexpected sandbox connection response: ${String(err)}`));
        return;
      }
      const rawUrl =
        parsed !== null && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>).url
          : undefined;
      const match = typeof rawUrl === 'string' ? LOOPBACK_HTTP_URL_RE.exec(rawUrl) : null;
      const localPort = match ? Number(match[1]) : 0;
      if (!match || localPort < 1 || localPort > 65535) {
        failStart(new Error(`Invalid sandbox connection endpoint: ${String(rawUrl)}`));
        return;
      }
      url = rawUrl as string;
      settled = true;
      clearTimeout(startTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        get url() {
          return closed ? '' : url;
        },
        check() {
          if (bgError) {
            throw bgError;
          }
        },
        close: closeChild,
      });
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (!settled) {
        if (err.code === 'ENOENT' || err.code === 'EACCES') {
          failStart(new CliUnsupportedError(err.message));
        } else {
          failStart(err);
        }
      } else if (!closed) {
        bgError = err;
      }
    });

    child.on('exit', (code) => {
      const detail = redactSecrets(stderrLines.join(' | '));
      if (!settled) {
        const lower = detail.toLowerCase();
        if (lower.includes('unknown flag') || lower.includes('unknown command')) {
          failStart(new CliUnsupportedError(detail));
        } else {
          failStart(
            new Error(
              `Failed to connect to sandbox (exit code ${code ?? 'null'})${detail ? `: ${detail}` : ''}`,
            ),
          );
        }
      } else if (!closed && code !== 0) {
        bgError = new Error(
          `Sandbox connection closed unexpectedly (exit code ${code ?? 'null'})${detail ? `: ${detail}` : ''}`,
        );
      }
    });
  });
}

const MAX_LIST_BOXES_PAGES = 10;

function abortReason(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  return reason instanceof Error ? reason : new DOMException('Operation cancelled.', 'AbortError');
}

function assertExecSucceeded(
  res: RunCommandResult,
  label: string,
  opts?: { includeStderr?: boolean },
): void {
  if (res.oomKilled === true) {
    throw new RsiboxClientError(
      'API_ERROR',
      `${label} was terminated due to out-of-memory (OOM).`,
    );
  }
  if (res.state !== 'done') {
    const detail = opts?.includeStderr ? redactSecrets(res.stderr.trim()) : '';
    throw new RsiboxClientError(
      'API_ERROR',
      detail
        ? `${label} did not complete (state: ${res.state}): ${detail}`
        : `${label} did not complete (state: ${res.state}).`,
    );
  }
  if (res.exitCode !== 0) {
    const detail = opts?.includeStderr ? redactSecrets(res.stderr.trim()) : '';
    const codeDesc = res.exitCode === null ? 'unknown exit code' : `code ${res.exitCode}`;
    throw new RsiboxClientError(
      'API_ERROR',
      detail ? `${label} exited with ${codeDesc}: ${detail}` : `${label} exited with ${codeDesc}.`,
    );
  }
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
  private clientInit: { generation: number; promise: Promise<RsiboxClient> } | null = null;
  private clientGeneration = 0;
  private readonly codeReadyTimeoutMs: number;

  constructor(opts: RsiboxSdkClientOptions) {
    this.opts = opts;
    this.codeReadyTimeoutMs = opts.codeReadyTimeoutMs ?? CODE_READY_WAIT_MS;
  }

  resetClient(): void {
    const prev = this.cachedClient;
    this.cachedClient = null;
    this.clientInit = null;
    this.clientGeneration += 1;
    if (prev) {
      void prev.close();
    }
    this.opts.onClientReset?.();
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

  private getClient(): Promise<RsiboxClient> {
    if (this.cachedClient) {
      return Promise.resolve(this.cachedClient);
    }
    const generation = this.clientGeneration;
    if (this.clientInit && this.clientInit.generation === generation) {
      return this.clientInit.promise;
    }
    // resetClient() may run (sign-out, key change, project switch) while the API key is
    // being read; never cache a client built from credentials that were reset meanwhile.
    const promise = (async () => {
      const apiKey = (await this.opts.getApiKey())?.trim() || undefined;
      if (generation !== this.clientGeneration) {
        throw new RsiboxClientError(
          'CANCELLED',
          'Session changed while reading credentials. Retry the operation.',
        );
      }
      const client = this.createSdkClient(apiKey ? { apiKey } : undefined);
      this.cachedClient = client;
      return client;
    })().finally(() => {
      if (this.clientInit?.promise === promise) {
        this.clientInit = null;
      }
    });
    this.clientInit = { generation, promise };
    return promise;
  }

  private async resolveEffectiveConfig(): Promise<ResolvedConfig> {
    const baseUrl = this.opts.getApiUrl()?.trim() || undefined;
    const project = this.opts.getProject()?.trim() || undefined;
    const apiKey = (await this.opts.getApiKey())?.trim() || undefined;
    return resolveConfig({
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      ...(project ? { project } : {}),
    });
  }

  async getResolvedProject(): Promise<string | undefined> {
    try {
      const cfg = await this.resolveEffectiveConfig();
      return cfg.project;
    } catch {
      return this.opts.getProject()?.trim() || process.env.RSIBOX_PROJECT?.trim() || undefined;
    }
  }

  private wrapError(
    err: unknown,
    signal?: AbortSignal,
    opts?: { resetOnAuthError?: boolean },
  ): RsiboxClientError {
    const shouldReset = opts?.resetOnAuthError ?? true;
    if (err instanceof RsiboxClientError) {
      if (shouldReset && err.kind === 'NOT_AUTHENTICATED') {
        this.resetClient();
      }
      return err;
    }
    const kind = classifySdkError(err, Boolean(signal?.aborted));
    if (shouldReset && kind === 'NOT_AUTHENTICATED') {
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
    const client = this.createSdkClient({ apiKey: trimmed, project: undefined });
    try {
      return await client.getMe(signal);
    } catch (err) {
      throw this.wrapError(err, signal, { resetOnAuthError: false });
    } finally {
      void client.close();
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
      let resolvedSlug = slug?.trim() || (await this.getResolvedProject()) || '';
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
      const items: SandboxResponse[] = [];
      const seenIds = new Set<string>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (let page = 0; page < MAX_LIST_BOXES_PAGES; page++) {
        const res = await client.listSandboxes(
          cursor ? { limit: 200, cursor } : { limit: 200 },
          signal,
        );
        for (const item of res.items) {
          if (item.id && !seenIds.has(item.id)) {
            seenIds.add(item.id);
            items.push(item);
          }
        }
        const next = typeof res.next_cursor === 'string' ? res.next_cursor.trim() : '';
        if (!next || seenCursors.has(next)) {
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      return mapSandboxList({ items, next_cursor: null });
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
      const gatewayFeatures = await this.getGatewayFeatures(client, signal);
      let box: SandboxResponse;
      if (created) {
        const req = buildJupyterCreateSandboxRequest(opts);
        if (req.spec !== undefined && gatewayFeatures.has('exposed_ports')) {
          req.spec.exposed_ports = [{ port, name: 'jupyter', protocol: 'http' }];
        }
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

      reportLine('Preparing Jupyter server…');
      let stderrBuf = '';
      const execResult = await client.runCommand(
        box.id,
        {
          cmd: [
            'sh',
            '-c',
            JUPYTER_REMOTE_SCRIPT,
            'rsibox-jupyter',
            String(port),
            workspace,
            installMode,
            'server',
          ],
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

      assertExecSucceeded(execResult, 'Jupyter bootstrap', { includeStderr: true });

      const ready = parseJupyterReadyOutput(execResult.stdout);
      const forward = await this.openJupyterForward(
        client,
        box.id,
        port,
        gatewayFeatures.has('p2p_sessions'),
        reportLine,
        signal,
      );
      if (signal?.aborted) {
        await forward.close();
        throw abortReason(signal);
      }

      const url = forward.url;
      const wsUrl = url.replace(/^http:\/\//, 'ws://');
      const region = box.region?.trim() || undefined;
      let closed = false;
      const close = () => {
        closed = true;
        return forward.close();
      };
      const isHealthy = (): boolean => {
        if (closed) {
          return false;
        }
        try {
          if (!forward.url) {
            return false;
          }
          forward.check();
          return true;
        } catch {
          return false;
        }
      };

      this.opts.log(
        `Jupyter server ready: box=${box.id} url=${url} port=${port}${region ? ` region=${region}` : ''}${ready.reused ? ' (reused)' : ''}`,
      );

      return {
        boxId: box.id,
        url,
        wsUrl,
        token: ready.token,
        port,
        ...(region ? { region } : {}),
        workspace,
        created,
        close,
        isHealthy,
      };
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }

  private async getGatewayFeatures(
    client: RsiboxClient,
    signal: AbortSignal | undefined,
  ): Promise<Set<string>> {
    try {
      const health = await client.computeHealth(signal);
      if (Array.isArray(health.sandbox_features)) {
        return new Set(health.sandbox_features);
      }
    } catch {
      // Older gateways without /compute/healthz sandbox_features fall back cleanly.
    }
    return new Set();
  }

  private async openJupyterForward(
    client: RsiboxClient,
    boxId: string,
    port: number,
    supportsP2P: boolean,
    reportLine: (line: string) => void,
    signal: AbortSignal | undefined,
  ): Promise<PortForwardHandle> {
    reportLine('Connecting to sandbox…');
    if (supportsP2P) {
      const env: NodeJS.ProcessEnv = { ...process.env };
      const apiUrl = this.opts.getApiUrl()?.trim();
      const project = this.opts.getProject()?.trim();
      const apiKey = (await this.opts.getApiKey())?.trim();
      if (apiUrl) {
        env.RSIBOX_API_URL = apiUrl;
      }
      if (project) {
        env.RSIBOX_PROJECT = project;
      }
      if (apiKey) {
        env.RSIBOX_API_KEY = apiKey;
      }
      const candidates: string[] = [];
      if (this.opts.cliBinary !== undefined && this.opts.cliBinary.length > 0) {
        candidates.push(this.opts.cliBinary);
      } else {
        const bundled = await resolveBundledCliBinary(this.opts.extensionPath);
        if (bundled !== undefined) {
          candidates.push(bundled);
        }
        candidates.push('rsibox');
      }
      for (const candidate of candidates) {
        try {
          return await openP2PCliForward(
            candidate,
            this.opts.spawnProcess ?? spawnChild,
            boxId,
            port,
            env,
            signal,
          );
        } catch (err) {
          if (!(err instanceof CliUnsupportedError)) {
            throw err;
          }
          this.opts.log(`[sdk] Connection helper unavailable (${candidate}): ${err.message}`);
        }
      }
    }
    return client.connectSandboxPort(boxId, port);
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

      const remoteFolder = callbacks?.workspace?.trim()
        ? validateJupyterWorkspace(callbacks.workspace)
        : undefined;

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
      assertExecSucceeded(prep, 'VS Code installation check', { includeStderr: true });

      const prepared = parseCodePrepareOutput(prep.stdout);
      reportLine('✓ VS Code installed');

      if (prepared.tunnel && isCodeTunnelReady(prepared.tunnel)) {
        return buildCodeEditorLink(prepared.tunnel.name, remoteFolder);
      }
      if (prepared.tunnel && prepared.tunnel.has_editor_link === false) {
        throw new RsiboxClientError(
          'API_ERROR',
          'The existing tunnel does not serve an editor; stop that tunnel inside the Box before retrying.',
        );
      }

      // Phase 2: start tunnel and stream until RSIBOX_CODE_READY is emitted
      let origin: string;
      let resolvedProject: string | undefined;
      try {
        const cfg = await this.resolveEffectiveConfig();
        origin = cfg.baseUrl;
        resolvedProject = cfg.project;
      } catch {
        origin = resolveOrigin(this.opts.getApiUrl()?.trim() || undefined);
        resolvedProject =
          this.opts.getProject()?.trim() || process.env.RSIBOX_PROJECT?.trim() || undefined;
      }
      const tunnelName = computeCodeTunnelName(origin, resolvedProject, box.id);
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

      let serveResult: RunCommandResult | null = null;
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
          return buildCodeEditorLink(outcome.ready.name, remoteFolder);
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
        return buildCodeEditorLink(outcome.ready.name, remoteFolder);
      }
      assertExecSucceeded(serveResult, 'VS Code tunnel', { includeStderr: true });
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
          this.opts.log(redactSecrets(chunk.replace(/\r?\n$/, '')));
          onOutput?.(chunk);
        },
        onStderr: (chunk) => {
          this.opts.log(redactSecrets(chunk.replace(/\r?\n$/, '')));
          onOutput?.(chunk);
        },
      });
      assertExecSucceeded(res, `Package-set "${pkgSet}"`);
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
      const stat = await fs.stat(localPath);
      if (!stat.isFile()) {
        throw new RsiboxClientError(
          'API_ERROR',
          `Cannot upload "${localPath}": path is not a regular file.`,
        );
      }
      const data = await fs.readFile(localPath);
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
    this.opts.log(`[sdk] Executing on ${boxId}: ${redactSecrets(command)}`);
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
            this.opts.log(redactSecrets(chunk.replace(/\r?\n$/, '')));
            onOutput?.(chunk);
          },
          onStderr: (chunk) => {
            this.opts.log(redactSecrets(chunk.replace(/\r?\n$/, '')));
            onOutput?.(chunk);
          },
        },
      );
      assertExecSucceeded(res, 'Command');
      return { stdout: res.stdout, stderr: res.stderr };
    } catch (err) {
      throw this.wrapError(err, signal);
    }
  }
}
