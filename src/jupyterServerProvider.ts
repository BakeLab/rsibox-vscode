import type * as vscode from 'vscode';
import {
  formatAccelerator,
  hasBoxTunnelPort,
  type JupyterConnectionInfo,
  type JupyterStartOptions,
  type RsiboxBox,
  type RsiboxProjectOffers,
} from './parsers';

export const JUPYTER_EXTENSION_ID = 'ms-toolsai.jupyter';
export const RSIBOX_JUPYTER_COLLECTION_ID = 'rsibox-gpu';
export const RSIBOX_JUPYTER_COLLECTION_LABEL = 'RSIBox GPU Sandboxes';
export const JUPYTER_DEFAULT_PORT = 8888;
export const DEFAULT_CONNECTION_CACHE_TTL_MS = 5 * 60_000;
export const CREATE_JUPYTER_SANDBOX_COMMAND_LABEL = '$(add) Create New RSIBox GPU Sandbox for Jupyter...';

/**
 * Lightweight type declarations matching Microsoft's official
 * `@vscode/jupyter-extension` (`ms-toolsai.jupyter`) public API,
 * keeping zero runtime npm dependencies.
 */
export interface JupyterServerConnectionInformation {
  readonly baseUrl: vscode.Uri;
  readonly token?: string;
  readonly headers?: Record<string, string>;
}

export interface JupyterServer {
  readonly id: string;
  readonly label: string;
  readonly connectionInformation?: JupyterServerConnectionInformation;
}

export interface JupyterServerProvider {
  onDidChangeServers?: vscode.Event<void>;
  provideJupyterServers(token: vscode.CancellationToken): vscode.ProviderResult<JupyterServer[]>;
  resolveJupyterServer(server: JupyterServer, token: vscode.CancellationToken): vscode.ProviderResult<JupyterServer>;
}

export interface JupyterServerCommand {
  label: string;
  description?: string;
  canBeAutoSelected?: boolean;
}

export interface JupyterServerCommandProvider {
  provideCommands(
    value: string | undefined,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<JupyterServerCommand[]>;
  handleCommand(
    command: JupyterServerCommand,
    token: vscode.CancellationToken,
  ): vscode.ProviderResult<JupyterServer>;
}

export interface JupyterServerCollection extends vscode.Disposable {
  readonly id: string;
  label: string;
  documentation?: vscode.Uri;
  commandProvider?: JupyterServerCommandProvider;
}

export interface JupyterExtensionApi {
  createJupyterServerCollection(
    id: string,
    label: string,
    serverProvider: JupyterServerProvider,
  ): JupyterServerCollection;
}

export interface JupyterCliClient {
  listBoxes(): Promise<RsiboxBox[]>;
  startJupyter(
    boxId?: string,
    opts?: JupyterStartOptions,
    callbacks?: { onLine?: (line: string) => void; signal?: AbortSignal },
  ): Promise<JupyterConnectionInfo>;
}

export interface SimpleEventEmitter<T> extends vscode.Disposable {
  readonly event: vscode.Event<T>;
  fire(data: T): void;
}

export interface JupyterExtensionHandle {
  readonly isActive: boolean;
  readonly exports?: unknown;
  activate(): Thenable<unknown>;
}

export interface JupyterHostAdapter {
  parseUri(value: string): vscode.Uri;
  createEmitter<T>(): SimpleEventEmitter<T>;
  createCancellationError(): Error;
  getJupyterExtension(): JupyterExtensionHandle | undefined;
  hasActiveNotebookEditor(): boolean;
  executeCommand<T = unknown>(command: string, ...args: unknown[]): Thenable<T>;
  showQuickPick<T extends vscode.QuickPickItem>(
    items: readonly T[],
    options: vscode.QuickPickOptions,
  ): Thenable<T | undefined>;
  showInputBox(options: vscode.InputBoxOptions): Thenable<string | undefined>;
  showInformationMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
  showWarningMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
  showErrorMessage<T extends string>(message: string, ...items: T[]): Thenable<T | undefined>;
  withProgress<T>(
    title: string,
    task: (report: (message: string) => void, token: vscode.CancellationToken) => Thenable<T>,
  ): Thenable<T>;
  copyToClipboard(text: string): Thenable<void>;
  openExternal(uri: vscode.Uri): Thenable<boolean>;
}

export interface RsiboxJupyterProviderOptions {
  cli: JupyterCliClient;
  host: JupyterHostAdapter;
  log?: (line: string) => void;
  getOffers?: () => RsiboxProjectOffers | null;
  getDefaultWorkspace?: () => string;
  onBoxesChanged?: () => void;
  cacheTtlMs?: number;
  now?: () => number;
}

interface CachedConnection {
  server: JupyterServer;
  info: JupyterConnectionInfo;
  cachedAtMs: number;
}

export function formatJupyterServerLabel(box: RsiboxBox): string {
  const baseName = box.name || box.id.slice(0, 12);
  const details: string[] = [];

  const gpu = formatAccelerator(box.accelerator);
  if (gpu) {
    details.push(gpu);
  }
  if (box.region) {
    details.push(`[${box.region}]`);
  }
  if (hasBoxTunnelPort(box, JUPYTER_DEFAULT_PORT)) {
    details.push(`Jupyter :${JUPYTER_DEFAULT_PORT}`);
  }

  return details.length > 0 ? `${baseName} (${details.join(' · ')})` : baseName;
}

export function formatCreatedJupyterServerLabel(info: JupyterConnectionInfo, requestedName?: string, accelerator?: string): string {
  const baseName = requestedName?.trim() || info.boxId.slice(0, 12);
  const details: string[] = [];
  if (accelerator?.trim()) {
    details.push(accelerator.trim().toUpperCase());
  }
  if (info.region) {
    details.push(`[${info.region}]`);
  }
  details.push(`Jupyter :${info.port}`);
  return `${baseName} (${details.join(' · ')})`;
}

export function buildJupyterConnectionInfo(
  info: JupyterConnectionInfo,
  parseUri: (value: string) => vscode.Uri,
): JupyterServerConnectionInformation {
  return {
    baseUrl: parseUri(info.url),
    token: info.token,
    headers: {
      Authorization: `token ${info.token}`,
    },
  };
}

export function isJupyterExtensionApi(exports: unknown): exports is JupyterExtensionApi {
  return (
    Boolean(exports) &&
    typeof exports === 'object' &&
    typeof (exports as Partial<JupyterExtensionApi>).createJupyterServerCollection === 'function'
  );
}

function linkCancellation(
  token: vscode.CancellationToken,
  abortController: AbortController,
): vscode.Disposable {
  if (token.isCancellationRequested) {
    abortController.abort();
    return { dispose: () => undefined };
  }
  return token.onCancellationRequested(() => abortController.abort());
}

export class RsiboxJupyterServerProvider
  implements JupyterServerProvider, JupyterServerCommandProvider, vscode.Disposable
{
  private readonly cli: JupyterCliClient;
  private readonly host: JupyterHostAdapter;
  private readonly log: (line: string) => void;
  private readonly getOffers: () => RsiboxProjectOffers | null;
  private readonly getDefaultWorkspace: () => string;
  private readonly onBoxesChanged?: () => void;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  private readonly changeEmitter: SimpleEventEmitter<void>;
  private readonly connectionCache = new Map<string, CachedConnection>();
  private collection: JupyterServerCollection | undefined;
  private registering: Promise<boolean> | null = null;

  readonly onDidChangeServers: vscode.Event<void>;

  constructor(options: RsiboxJupyterProviderOptions) {
    this.cli = options.cli;
    this.host = options.host;
    this.log = options.log ?? (() => undefined);
    this.getOffers = options.getOffers ?? (() => null);
    this.getDefaultWorkspace = options.getDefaultWorkspace ?? (() => '/root/workspace');
    this.onBoxesChanged = options.onBoxesChanged;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CONNECTION_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());

    this.changeEmitter = this.host.createEmitter<void>();
    this.onDidChangeServers = this.changeEmitter.event;
  }

  get isRegistered(): boolean {
    return this.collection !== undefined;
  }

  getCachedConnection(boxId: string): JupyterConnectionInfo | undefined {
    const cached = this.getValidCacheEntry(boxId);
    return cached?.info;
  }

  /**
   * Soft-integrates with `ms-toolsai.jupyter`. Safe to call multiple times:
   * returns `false` without throwing when the Jupyter extension is not installed
   * or does not expose `createJupyterServerCollection`.
   */
  async registerIfAvailable(): Promise<boolean> {
    if (this.collection) {
      return true;
    }
    if (this.registering) {
      return this.registering;
    }

    const run = async (): Promise<boolean> => {
      const ext = this.host.getJupyterExtension();
      if (!ext) {
        this.log(`[jupyter] ${JUPYTER_EXTENSION_ID} not installed; skipping JupyterServerCollection registration.`);
        return false;
      }

      try {
        const exportsObj = ext.isActive ? ext.exports : await ext.activate();
        if (!isJupyterExtensionApi(exportsObj)) {
          this.log(`[jupyter] ${JUPYTER_EXTENSION_ID} does not expose createJupyterServerCollection; skipping.`);
          return false;
        }

        const collection = exportsObj.createJupyterServerCollection(
          RSIBOX_JUPYTER_COLLECTION_ID,
          RSIBOX_JUPYTER_COLLECTION_LABEL,
          this,
        );
        collection.documentation = this.host.parseUri('https://rsibox.ai');
        collection.commandProvider = this;
        this.collection = collection;
        this.log(`[jupyter] Registered JupyterServerCollection "${RSIBOX_JUPYTER_COLLECTION_ID}".`);
        return true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`[jupyter] Failed to register JupyterServerCollection: ${msg}`);
        return false;
      }
    };

    this.registering = run().finally(() => {
      this.registering = null;
    });
    return this.registering;
  }

  invalidateBox(boxId: string): void {
    this.connectionCache.delete(boxId);
    this.changeEmitter.fire();
  }

  invalidateAll(): void {
    this.connectionCache.clear();
    this.changeEmitter.fire();
  }

  notifyServersChanged(): void {
    this.changeEmitter.fire();
  }

  async provideJupyterServers(token: vscode.CancellationToken): Promise<JupyterServer[]> {
    if (token.isCancellationRequested) {
      return [];
    }

    let boxes: RsiboxBox[];
    try {
      boxes = await this.cli.listBoxes();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`[jupyter] Failed to list boxes for kernel picker: ${msg}`);
      return [];
    }

    if (token.isCancellationRequested) {
      return [];
    }

    const running = boxes.filter((box) => box.state === 'running');
    const runningIds = new Set(running.map((box) => box.id));

    // Evict cached connections for boxes that are no longer running
    for (const cachedId of this.connectionCache.keys()) {
      if (!runningIds.has(cachedId)) {
        this.connectionCache.delete(cachedId);
      }
    }

    // Highlight boxes already exposing port 8888 first, then GPU boxes, then newest
    running.sort((a, b) => {
      const aJupyter = hasBoxTunnelPort(a, JUPYTER_DEFAULT_PORT) ? 0 : 1;
      const bJupyter = hasBoxTunnelPort(b, JUPYTER_DEFAULT_PORT) ? 0 : 1;
      if (aJupyter !== bJupyter) {
        return aJupyter - bJupyter;
      }
      const aGpu = a.accelerator ? 0 : 1;
      const bGpu = b.accelerator ? 0 : 1;
      if (aGpu !== bGpu) {
        return aGpu - bGpu;
      }
      return b.createdMs - a.createdMs;
    });

    return running.map((box) => ({
      id: box.id,
      label: formatJupyterServerLabel(box),
    }));
  }

  async resolveJupyterServer(
    server: JupyterServer,
    token: vscode.CancellationToken,
  ): Promise<JupyterServer> {
    if (token.isCancellationRequested) {
      throw this.host.createCancellationError();
    }

    const cached = this.getValidCacheEntry(server.id);
    if (cached) {
      return {
        ...cached.server,
        label: server.label || cached.server.label,
      };
    }

    const workspace = this.getDefaultWorkspace().trim() || '/root/workspace';
    const info = await this.startJupyterWithProgress(
      `Starting Jupyter server on ${server.label}…`,
      server.id,
      { noBrowser: true, workspace },
      token,
    );

    const resolved: JupyterServer = {
      id: info.boxId || server.id,
      label: server.label,
      connectionInformation: buildJupyterConnectionInfo(info, (u) => this.host.parseUri(u)),
    };

    this.connectionCache.set(resolved.id, {
      server: resolved,
      info,
      cachedAtMs: this.now(),
    });
    return resolved;
  }

  provideCommands(
    _value: string | undefined,
    token: vscode.CancellationToken,
  ): JupyterServerCommand[] {
    if (token.isCancellationRequested) {
      return [];
    }
    return [
      {
        label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL,
        description: 'Launch a new RSIBox GPU sandbox and attach directly to this notebook',
      },
    ];
  }

  async handleCommand(
    command: JupyterServerCommand,
    token: vscode.CancellationToken,
  ): Promise<JupyterServer | undefined> {
    if (command.label !== CREATE_JUPYTER_SANDBOX_COMMAND_LABEL) {
      return undefined;
    }
    if (token.isCancellationRequested) {
      throw this.host.createCancellationError();
    }

    const offers = this.getOffers();
    const offeredGpus = offers?.gpus?.offered ?? [];

    interface ComputeQuickPickItem extends vscode.QuickPickItem {
      accelerator?: string;
    }

    const computeItems: ComputeQuickPickItem[] = [
      ...offeredGpus.map((gpu) => ({
        label: `$(chip) ${gpu.toUpperCase()} GPU`,
        description: `Create new ${gpu.toUpperCase()} sandbox with Jupyter`,
        accelerator: gpu,
      })),
      ...(offeredGpus.length === 0
        ? [
            {
              label: '$(chip) Default GPU (h100)',
              description: 'Create new GPU sandbox with Jupyter',
              accelerator: 'h100',
            },
          ]
        : []),
      {
        label: '$(vm) CPU Only',
        description: 'Create new CPU sandbox with Jupyter',
        accelerator: undefined,
      },
    ];

    const pickedCompute = await this.host.showQuickPick(computeItems, {
      title: 'Create New RSIBox Sandbox for Jupyter',
      placeHolder: 'Select compute accelerator for the new Jupyter sandbox',
    });
    if (!pickedCompute) {
      // Returning undefined navigates back to the Kernel Picker per @vscode/jupyter-extension contract
      return undefined;
    }

    if (token.isCancellationRequested) {
      throw this.host.createCancellationError();
    }

    const rawName = await this.host.showInputBox({
      title: 'Sandbox Name (optional)',
      prompt: 'Enter a name for the new RSIBox Jupyter sandbox, or press Enter for an auto-generated name',
      placeHolder: pickedCompute.accelerator ? `jupyter-${pickedCompute.accelerator}` : 'jupyter-cpu',
    });
    if (rawName === undefined) {
      return undefined;
    }

    const workspace = this.getDefaultWorkspace().trim() || '/root/workspace';
    const opts: JupyterStartOptions = {
      noBrowser: true,
      workspace,
      ...(pickedCompute.accelerator ? { accelerator: pickedCompute.accelerator } : {}),
      ...(rawName.trim() ? { name: rawName.trim() } : {}),
    };

    const title = pickedCompute.accelerator
      ? `Creating ${pickedCompute.accelerator.toUpperCase()} RSIBox for Jupyter…`
      : 'Creating RSIBox for Jupyter…';

    const info = await this.startJupyterWithProgress(title, undefined, opts, token);
    const label = formatCreatedJupyterServerLabel(info, rawName, pickedCompute.accelerator);
    const resolved: JupyterServer = {
      id: info.boxId,
      label,
      connectionInformation: buildJupyterConnectionInfo(info, (u) => this.host.parseUri(u)),
    };

    this.connectionCache.set(resolved.id, {
      server: resolved,
      info,
      cachedAtMs: this.now(),
    });
    this.changeEmitter.fire();
    this.onBoxesChanged?.();
    return resolved;
  }

  /**
   * Implements `rsibox.connectJupyter`.
   * Gracefully guides installation when `ms-toolsai.jupyter` is missing,
   * or pre-warms a box and opens the native Notebook Kernel Picker.
   */
  async connectJupyter(box?: RsiboxBox): Promise<void> {
    const ext = this.host.getJupyterExtension();
    if (!ext) {
      const actions: string[] = ['Install Jupyter Extension'];
      if (box && box.state === 'running') {
        actions.push('Start & Copy URL');
      }
      const choice = await this.host.showWarningMessage(
        'The Microsoft Jupyter extension (ms-toolsai.jupyter) is required to attach RSIBox GPU kernels directly to local .ipynb notebooks.',
        ...actions,
      );
      if (choice === 'Install Jupyter Extension') {
        await this.host.executeCommand('workbench.extensions.installExtension', JUPYTER_EXTENSION_ID);
        const registered = await this.registerIfAvailable();
        if (registered) {
          void this.host.showInformationMessage(
            'Jupyter extension installed! Open any .ipynb notebook and select "RSIBox GPU Sandboxes" in the Kernel Picker.',
          );
        }
      } else if (choice === 'Start & Copy URL' && box) {
        await this.warmAndNotifyBox(box);
      }
      return;
    }

    await this.registerIfAvailable();

    if (box) {
      if (box.state !== 'running') {
        void this.host.showWarningMessage(
          `Box "${box.name || box.id.slice(0, 12)}" is ${box.state}; Jupyter kernels require a running Box.`,
        );
        return;
      }
      const openPicker = this.host.hasActiveNotebookEditor();
      const ready = await this.warmAndNotifyBox(box, openPicker);
      if (ready && openPicker) {
        await this.host.executeCommand('notebook.selectKernel');
      }
      return;
    }

    if (this.host.hasActiveNotebookEditor()) {
      await this.host.executeCommand('notebook.selectKernel');
      return;
    }

    const choice = await this.host.showInformationMessage(
      'Open any local .ipynb notebook and click "Select Kernel" → "RSIBox GPU Sandboxes" to attach directly to a GPU kernel.',
      'Open Notebook Kernel Picker',
    );
    if (choice === 'Open Notebook Kernel Picker') {
      await this.host.executeCommand('notebook.selectKernel');
    }
  }

  dispose(): void {
    this.connectionCache.clear();
    this.collection?.dispose();
    this.collection = undefined;
    this.changeEmitter.dispose();
  }

  private getValidCacheEntry(boxId: string): CachedConnection | undefined {
    const entry = this.connectionCache.get(boxId);
    if (!entry) {
      return undefined;
    }
    if (this.now() - entry.cachedAtMs > this.cacheTtlMs) {
      this.connectionCache.delete(boxId);
      return undefined;
    }
    return entry;
  }

  private async startJupyterWithProgress(
    title: string,
    boxId: string | undefined,
    opts: JupyterStartOptions,
    outerToken?: vscode.CancellationToken,
  ): Promise<JupyterConnectionInfo> {
    return this.host.withProgress(title, async (report, progressToken) => {
      const ac = new AbortController();
      const disposables: vscode.Disposable[] = [linkCancellation(progressToken, ac)];
      if (outerToken) {
        disposables.push(linkCancellation(outerToken, ac));
      }

      try {
        return await this.cli.startJupyter(boxId, opts, {
          signal: ac.signal,
          onLine: (line) => report(line),
        });
      } catch (err) {
        if (ac.signal.aborted || outerToken?.isCancellationRequested || progressToken.isCancellationRequested) {
          throw this.host.createCancellationError();
        }
        throw err;
      } finally {
        for (const d of disposables) {
          d.dispose();
        }
      }
    });
  }

  private async warmAndNotifyBox(box: RsiboxBox, nonBlockingNotify = false): Promise<boolean> {
    const label = formatJupyterServerLabel(box);
    try {
      const resolved = await this.resolveJupyterServer(
        { id: box.id, label },
        { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) },
      );
      const cached = this.getCachedConnection(resolved.id);
      const urlWithToken = cached
        ? `${cached.url}${cached.url.includes('?') ? '&' : '?'}token=${cached.token}`
        : resolved.connectionInformation?.baseUrl.toString();

      const notify = async () => {
        const action = await this.host.showInformationMessage(
          `Jupyter server ready on ${box.name || box.id.slice(0, 12)}. Select "RSIBox GPU Sandboxes" in any .ipynb Kernel Picker.`,
          'Copy Tokenized URL',
          'Open in Browser',
        );
        if (action === 'Copy Tokenized URL' && urlWithToken) {
          await this.host.copyToClipboard(urlWithToken);
          void this.host.showInformationMessage('Copied Jupyter URL to clipboard.');
        } else if (action === 'Open in Browser' && urlWithToken) {
          await this.host.openExternal(this.host.parseUri(urlWithToken));
        }
      };

      if (nonBlockingNotify) {
        void notify();
      } else {
        await notify();
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void this.host.showErrorMessage(`Failed to start Jupyter on ${box.name || box.id.slice(0, 12)}: ${msg}`);
      return false;
    }
  }
}

export function createVscodeJupyterHost(vscodeApi: typeof vscode): JupyterHostAdapter {
  return {
    parseUri: (value: string) => vscodeApi.Uri.parse(value),
    createEmitter: <T>() => new vscodeApi.EventEmitter<T>(),
    createCancellationError: () => new vscodeApi.CancellationError(),
    getJupyterExtension: () => vscodeApi.extensions.getExtension(JUPYTER_EXTENSION_ID),
    hasActiveNotebookEditor: () => vscodeApi.window.activeNotebookEditor !== undefined,
    executeCommand: <T = unknown>(command: string, ...args: unknown[]) =>
      vscodeApi.commands.executeCommand<T>(command, ...args),
    showQuickPick: <T extends vscode.QuickPickItem>(
      items: readonly T[],
      options: vscode.QuickPickOptions,
    ) => vscodeApi.window.showQuickPick(items, options),
    showInputBox: (options: vscode.InputBoxOptions) => vscodeApi.window.showInputBox(options),
    showInformationMessage: <T extends string>(message: string, ...items: T[]) =>
      vscodeApi.window.showInformationMessage(message, ...items),
    showWarningMessage: <T extends string>(message: string, ...items: T[]) =>
      vscodeApi.window.showWarningMessage(message, ...items),
    showErrorMessage: <T extends string>(message: string, ...items: T[]) =>
      vscodeApi.window.showErrorMessage(message, ...items),
    withProgress: <T>(
      title: string,
      task: (report: (message: string) => void, token: vscode.CancellationToken) => Thenable<T>,
    ) =>
      vscodeApi.window.withProgress(
        {
          location: vscodeApi.ProgressLocation.Notification,
          title,
          cancellable: true,
        },
        (progress, token) => task((message) => progress.report({ message }), token),
      ),
    copyToClipboard: (text: string) => vscodeApi.env.clipboard.writeText(text),
    openExternal: (uri: vscode.Uri) => vscodeApi.env.openExternal(uri),
  };
}
