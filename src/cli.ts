import { execFile, spawn } from 'node:child_process';
import {
  buildCodeArgs,
  buildCreateBoxArgs,
  buildDownloadArgs,
  buildExecArgs,
  buildJupyterArgs,
  buildPackageSetArgs,
  buildUploadArgs,
  classifyCliError,
  parseBoxEvents,
  parseBoxList,
  parseCodeEditorUrl,
  parseDeviceAuthPrompt,
  parseJupyterConnectionInfo,
  parseProjectList,
  parseProjectOffers,
  type CliErrorKind,
  type CodeTunnelLink,
  type CreateBoxInput,
  type DeviceAuthPrompt,
  type JupyterConnectionInfo,
  type JupyterStartOptions,
  type PackageSetName,
  type RsiboxBox,
  type RsiboxLifecycleEventsResult,
  type RsiboxProject,
  type RsiboxProjectOffers,
} from './parsers';

export type { JupyterConnectionInfo, JupyterStartOptions };

export class RsiboxCliError extends Error {
  readonly kind: CliErrorKind;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;

  constructor(
    kind: CliErrorKind,
    message: string,
    options?: { exitCode?: number | null; stderr?: string; stdout?: string },
  ) {
    super(message);
    this.name = 'RsiboxCliError';
    this.kind = kind;
    this.exitCode = options?.exitCode ?? null;
    this.stderr = options?.stderr ?? '';
    this.stdout = options?.stdout ?? '';
  }
}

export interface StreamCallbacks {
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  signal?: AbortSignal;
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

export class RsiboxCli {
  private resolvedBin: string | null = null;
  private readonly getConfiguredPath: () => string;
  private readonly log: (line: string) => void;

  constructor(getConfiguredPath: () => string, log: (line: string) => void) {
    this.getConfiguredPath = getConfiguredPath;
    this.log = log;
  }

  resetBinaryCache(): void {
    this.resolvedBin = null;
  }

  getActiveBinary(): string {
    return this.resolvedBin ?? (this.getConfiguredPath().trim() || 'rsibox');
  }

  private getCandidates(): string[] {
    const configured = this.getConfiguredPath().trim() || 'rsibox';
    if (this.resolvedBin && (this.resolvedBin === configured || (configured === 'rsibox' && this.resolvedBin === 'rsi'))) {
      return [this.resolvedBin];
    }
    if (configured === 'rsibox') {
      return ['rsibox', 'rsi'];
    }
    return [configured];
  }

  private execRaw(args: string[], timeoutMs = 30_000): Promise<{ stdout: string; stderr: string }> {
    const candidates = this.getCandidates();
    const attempt = (idx: number): Promise<{ stdout: string; stderr: string }> => {
      const bin = candidates[idx];
      return new Promise((resolve, reject) => {
        execFile(
          bin,
          args,
          {
            timeout: timeoutMs,
            maxBuffer: 10 * 1024 * 1024,
            env: { ...process.env, NO_COLOR: '1' },
          },
          (err, stdout, stderr) => {
            if (!err) {
              this.resolvedBin = bin;
              resolve({ stdout, stderr });
              return;
            }
            const errCode = (err as NodeJS.ErrnoException).code;
            if (errCode === 'ENOENT' && idx + 1 < candidates.length) {
              void attempt(idx + 1).then(resolve, reject);
              return;
            }
            const kind = classifyCliError(errCode, stderr, stdout);
            const message =
              kind === 'NOT_INSTALLED'
                ? `Could not find "${this.getConfiguredPath().trim() || 'rsibox'}" CLI on PATH.`
                : (stderr.trim() || err.message || 'rsibox CLI command failed');
            const exitCode = typeof (err as { code?: unknown }).code === 'number'
              ? ((err as { code: number }).code)
              : null;
            reject(new RsiboxCliError(kind, message, { exitCode, stderr, stdout }));
          },
        );
      });
    };
    return attempt(0);
  }

  private spawnStreaming(
    args: string[],
    callbacks?: StreamCallbacks,
  ): Promise<{ stdout: string; stderr: string }> {
    const candidates = this.getCandidates();
    this.log(`$ ${candidates[0]} ${args.join(' ')}`);

    const attempt = (idx: number): Promise<{ stdout: string; stderr: string }> => {
      const bin = candidates[idx];
      return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, NO_COLOR: '1' },
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const onAbort = () => {
          if (!child.killed) {
            child.kill('SIGTERM');
          }
        };
        if (callbacks?.signal) {
          if (callbacks.signal.aborted) {
            onAbort();
          } else {
            callbacks.signal.addEventListener('abort', onAbort, { once: true });
          }
        }

        const cleanup = () => {
          callbacks?.signal?.removeEventListener('abort', onAbort);
        };

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
          callbacks?.onStdout?.(chunk);
        });

        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
          callbacks?.onStderr?.(chunk);
        });

        child.on('error', (err: NodeJS.ErrnoException) => {
          cleanup();
          if (settled) {
            return;
          }
          if (err.code === 'ENOENT' && idx + 1 < candidates.length) {
            settled = true;
            void attempt(idx + 1).then(resolve, reject);
            return;
          }
          settled = true;
          const kind = classifyCliError(err.code, stderr, stdout);
          reject(
            new RsiboxCliError(
              kind,
              kind === 'NOT_INSTALLED'
                ? `Could not find "${this.getConfiguredPath().trim() || 'rsibox'}" CLI on PATH.`
                : err.message,
              { stderr, stdout },
            ),
          );
        });

        child.on('close', (code) => {
          cleanup();
          if (settled) {
            return;
          }
          settled = true;
          if (callbacks?.signal?.aborted) {
            reject(new RsiboxCliError('CLI_ERROR', 'Operation cancelled.', { exitCode: code, stderr, stdout }));
            return;
          }
          if (code === 0) {
            this.resolvedBin = bin;
            resolve({ stdout, stderr });
            return;
          }
          const kind = classifyCliError(code, stderr, stdout);
          const msg = stderr.trim() || stdout.trim() || `rsibox exited with code ${code ?? 'unknown'}`;
          reject(new RsiboxCliError(kind, msg, { exitCode: code, stderr, stdout }));
        });
      });
    };

    return attempt(0);
  }

  async listProjects(): Promise<RsiboxProject[]> {
    const { stdout } = await this.execRaw(['project', 'list', '--json']);
    return parseProjectList(stdout);
  }

  async useProject(slug: string): Promise<void> {
    this.log(`$ ${this.getActiveBinary()} project use ${slug}`);
    await this.execRaw(['project', 'use', slug]);
  }

  async getProjectOffers(slug?: string): Promise<RsiboxProjectOffers> {
    const args = slug ? ['project', 'offers', slug, '--json'] : ['project', 'offers', '--json'];
    const { stdout } = await this.execRaw(args);
    return parseProjectOffers(stdout);
  }

  async listBoxes(): Promise<RsiboxBox[]> {
    const { stdout } = await this.execRaw(['box', 'ls', '--json', '--limit', '200']);
    return parseBoxList(stdout);
  }

  async getBoxRaw(boxId: string): Promise<string> {
    const { stdout } = await this.execRaw(['box', 'get', boxId]);
    return stdout;
  }

  async getBoxEvents(boxId: string): Promise<RsiboxLifecycleEventsResult> {
    const { stdout } = await this.execRaw(['box', 'events', boxId, '--json']);
    return parseBoxEvents(stdout);
  }

  async stopBox(boxId: string): Promise<string> {
    this.log(`$ ${this.getActiveBinary()} box stop ${boxId}`);
    const { stdout } = await this.execRaw(['box', 'stop', boxId], 60_000);
    return stdout.trim();
  }

  async logout(): Promise<string> {
    this.log(`$ ${this.getActiveBinary()} logout`);
    const { stdout } = await this.execRaw(['logout'], 30_000);
    return stdout.trim();
  }

  async createBox(
    input: CreateBoxInput,
    onProgress?: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    const args = buildCreateBoxArgs(input);
    let stderrBuf = '';
    const { stdout } = await this.spawnStreaming(args, {
      signal,
      onStdout: (chunk) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) {
            this.log(line);
          }
        }
      },
      onStderr: (chunk) => {
        stderrBuf += chunk;
        const lines = stderrBuf.split(/\r?\n/);
        stderrBuf = lines.pop() ?? '';
        for (const line of lines) {
          const clean = line.trim();
          if (clean) {
            this.log(clean);
            onProgress?.(clean);
          }
        }
      },
    });
    if (stderrBuf.trim()) {
      this.log(stderrBuf.trim());
      onProgress?.(stderrBuf.trim());
    }
    return stdout.trim();
  }

  async openCodeTunnel(boxId: string, callbacks?: CodeTunnelCallbacks): Promise<CodeTunnelLink> {
    const args = buildCodeArgs(boxId);
    let stderrWindow = '';
    let stderrLineBuf = '';
    let lastNotifiedCode = '';

    const { stdout } = await this.spawnStreaming(args, {
      signal: callbacks?.signal,
      onStdout: (chunk) => {
        for (const line of chunk.split(/\r?\n/)) {
          if (line.trim()) {
            this.log(line);
          }
        }
      },
      onStderr: (chunk) => {
        stderrWindow = (stderrWindow + chunk).slice(-4096);
        const prompt = parseDeviceAuthPrompt(stderrWindow);
        if (prompt && prompt.userCode !== lastNotifiedCode) {
          lastNotifiedCode = prompt.userCode;
          callbacks?.onDeviceAuth?.(prompt);
        }

        stderrLineBuf += chunk;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          const clean = line.trim();
          if (clean) {
            this.log(clean);
            callbacks?.onLine?.(clean);
          }
        }
      },
    });

    const link = parseCodeEditorUrl(stdout);
    if (!link) {
      throw new RsiboxCliError(
        'CLI_ERROR',
        `rsibox code completed without a valid vscode.dev tunnel URL. Output: ${stdout.trim() || '(empty)'}`,
        { stdout },
      );
    }
    return link;
  }

  async startJupyter(
    boxId?: string,
    opts?: JupyterStartOptions,
    callbacks?: JupyterStartCallbacks,
  ): Promise<JupyterConnectionInfo> {
    const args = buildJupyterArgs(boxId, opts);
    let stderrLineBuf = '';

    const { stdout, stderr } = await this.spawnStreaming(args, {
      signal: callbacks?.signal,
      onStderr: (chunk) => {
        stderrLineBuf += chunk;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          const clean = line.trim();
          if (clean) {
            this.log(clean);
            callbacks?.onLine?.(clean);
          }
        }
      },
    });

    if (stderrLineBuf.trim()) {
      this.log(stderrLineBuf.trim());
      callbacks?.onLine?.(stderrLineBuf.trim());
    }

    try {
      const info = parseJupyterConnectionInfo(stdout);
      this.log(
        `Jupyter server ready: box=${info.boxId} url=${info.url} port=${info.port}${info.region ? ` region=${info.region}` : ''}`,
      );
      return info;
    } catch (err) {
      throw new RsiboxCliError(
        'CLI_ERROR',
        err instanceof Error ? err.message : String(err),
        { stdout, stderr },
      );
    }
  }

  async installPackageSet(
    boxId: string,
    pkgSet: PackageSetName,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const args = buildPackageSetArgs(boxId, pkgSet);
    await this.spawnStreaming(args, {
      signal,
      onStdout: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
      onStderr: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
    });
  }

  async uploadFile(
    boxId: string,
    localPath: string,
    remotePath: string,
    onOutput?: (chunk: string) => void,
  ): Promise<string> {
    const args = buildUploadArgs(boxId, localPath, remotePath);
    const { stdout } = await this.spawnStreaming(args, {
      onStdout: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
      onStderr: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
    });
    return stdout.trim();
  }

  async downloadFile(
    boxId: string,
    remotePath: string,
    localPath: string,
    onOutput?: (chunk: string) => void,
  ): Promise<string> {
    const args = buildDownloadArgs(boxId, remotePath, localPath);
    const { stdout } = await this.spawnStreaming(args, {
      onStdout: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
      onStderr: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
    });
    return stdout.trim();
  }

  async execCommand(
    boxId: string,
    command: string,
    onOutput?: (chunk: string) => void,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string }> {
    const args = buildExecArgs(boxId, command);
    return this.spawnStreaming(args, {
      signal,
      onStdout: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
      onStderr: (chunk) => {
        this.log(chunk.replace(/\r?\n$/, ''));
        onOutput?.(chunk);
      },
    });
  }
}
