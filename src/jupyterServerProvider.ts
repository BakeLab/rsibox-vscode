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
export const CREATE_JUPYTER_SANDBOX_COMMAND_LABEL = '$(add) Create New RSIBox GPU Sandbox for Jupyter...';

export interface JupyterServer {
  readonly id: string;
  readonly label: string;
  readonly connectionInformation?: { readonly baseUrl: vscode.Uri; readonly token?: string; readonly headers?: Record<string, string> };
}
export interface JupyterServerCommand { label: string; description?: string; canBeAutoSelected?: boolean; }
export interface JupyterServerCommandProvider {
  provideCommands(value: string | undefined, token: vscode.CancellationToken): vscode.ProviderResult<JupyterServerCommand[]>;
  handleCommand(command: JupyterServerCommand, token: vscode.CancellationToken): vscode.ProviderResult<JupyterServer>;
}
export interface JupyterServerProvider {
  onDidChangeServers?: vscode.Event<void>;
  provideJupyterServers(token: vscode.CancellationToken): vscode.ProviderResult<JupyterServer[]>;
  resolveJupyterServer(server: JupyterServer, token: vscode.CancellationToken): vscode.ProviderResult<JupyterServer>;
}
export interface JupyterServerCollection extends vscode.Disposable {
  readonly id: string;
  label: string;
  documentation?: vscode.Uri;
  commandProvider?: JupyterServerCommandProvider;
}
export interface JupyterExtensionApi {
  createJupyterServerCollection(id: string, label: string, serverProvider: JupyterServerProvider): JupyterServerCollection;
}
export interface JupyterSdkClient {
  listBoxes(): Promise<RsiboxBox[]>;
  startJupyter(boxId?: string, opts?: JupyterStartOptions, callbacks?: { onLine?: (line: string) => void; signal?: AbortSignal }): Promise<JupyterConnectionInfo>;
}
export interface RsiboxJupyterProviderOptions {
  client: JupyterSdkClient;
  vscode: typeof vscode;
  log?: (line: string) => void;
  getOffers?: () => RsiboxProjectOffers | null;
  getDefaultWorkspace?: () => string;
  onBoxesChanged?: () => void;
}

const formatLabel = (name: string, parts: Array<string | null | undefined | false>): string => {
  const details = parts.filter((p): p is string => Boolean(p));
  return details.length > 0 ? `${name} (${details.join(' · ')})` : name;
};

export const formatJupyterServerLabel = (box: RsiboxBox): string =>
  formatLabel(box.name || box.id.slice(0, 12), [
    formatAccelerator(box.accelerator),
    box.region && `[${box.region}]`,
    hasBoxTunnelPort(box, JUPYTER_DEFAULT_PORT) && `Jupyter :${JUPYTER_DEFAULT_PORT}`,
  ]);

const NOOP_TOKEN: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };

export class RsiboxJupyterServerProvider
  implements JupyterServerProvider, JupyterServerCommandProvider, vscode.Disposable
{
  private readonly changeEmitter: vscode.EventEmitter<void>;
  private readonly cache = new Map<string, { server: JupyterServer; info: JupyterConnectionInfo }>();
  private collection: JupyterServerCollection | undefined;
  private registering: Promise<boolean> | null = null;
  // Bumped by invalidate*(); a server start that began before an invalidation (sign-out,
  // project/API switch, box stop) must not repopulate the cache with its stale token.
  private cacheGeneration = 0;
  readonly onDidChangeServers: vscode.Event<void>;

  constructor(private readonly opts: RsiboxJupyterProviderOptions) {
    this.changeEmitter = new opts.vscode.EventEmitter<void>();
    this.onDidChangeServers = this.changeEmitter.event;
  }

  get isRegistered(): boolean { return this.collection !== undefined; }
  getCachedConnection(boxId: string): JupyterConnectionInfo | undefined { return this.cache.get(boxId)?.info; }
  invalidateBox(boxId: string): void {
    this.cacheGeneration += 1;
    const prev = this.cache.get(boxId);
    this.cache.delete(boxId);
    void prev?.info.close?.();
    this.changeEmitter.fire();
  }
  invalidateAll(): void {
    this.cacheGeneration += 1;
    for (const entry of this.cache.values()) void entry.info.close?.();
    this.cache.clear();
    this.changeEmitter.fire();
  }
  notifyServersChanged(): void { this.changeEmitter.fire(); }

  async registerIfAvailable(): Promise<boolean> {
    if (this.collection) return true;
    if (this.registering) return this.registering;
    const { vscode: vs, log } = this.opts;
    this.registering = (async () => {
      const ext = vs.extensions.getExtension(JUPYTER_EXTENSION_ID);
      if (!ext) { log?.(`[jupyter] ${JUPYTER_EXTENSION_ID} not installed; skipping.`); return false; }
      try {
        const api = (ext.isActive ? ext.exports : await ext.activate()) as Partial<JupyterExtensionApi> | undefined;
        if (typeof api?.createJupyterServerCollection !== 'function') {
          log?.(`[jupyter] ${JUPYTER_EXTENSION_ID} missing createJupyterServerCollection.`);
          return false;
        }
        this.collection = api.createJupyterServerCollection(RSIBOX_JUPYTER_COLLECTION_ID, RSIBOX_JUPYTER_COLLECTION_LABEL, this);
        this.collection.documentation = vs.Uri.parse('https://rsibox.ai');
        this.collection.commandProvider = this;
        log?.(`[jupyter] Registered "${RSIBOX_JUPYTER_COLLECTION_ID}".`);
        return true;
      } catch (err) {
        log?.(`[jupyter] Registration failed: ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    })().finally(() => { this.registering = null; });
    return this.registering;
  }

  async provideJupyterServers(token: vscode.CancellationToken): Promise<JupyterServer[]> {
    if (token.isCancellationRequested) return [];
    const generation = this.cacheGeneration;
    let boxes: RsiboxBox[];
    try { boxes = await this.opts.client.listBoxes(); } catch (err) {
      this.opts.log?.(`[jupyter] Failed to list boxes: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the token can flip during the await above; TS keeps the stale narrowing
    if (token.isCancellationRequested) return [];
    if (generation !== this.cacheGeneration) return [];
    const running = boxes.filter((b) => b.state === 'running');
    const runningIds = new Set(running.map((b) => b.id));
    for (const [id, entry] of this.cache.entries()) {
      if (!runningIds.has(id)) {
        this.cache.delete(id);
        void entry.info.close?.();
      }
    }
    running.sort((a, b) => {
      const byTunnel = Number(hasBoxTunnelPort(b, JUPYTER_DEFAULT_PORT)) - Number(hasBoxTunnelPort(a, JUPYTER_DEFAULT_PORT));
      if (byTunnel !== 0) return byTunnel;
      const byGpu = Number(b.accelerator !== null) - Number(a.accelerator !== null);
      return byGpu !== 0 ? byGpu : b.createdMs - a.createdMs;
    });
    return running.map((box) => ({ id: box.id, label: formatJupyterServerLabel(box) }));
  }

  async resolveJupyterServer(server: JupyterServer, token: vscode.CancellationToken): Promise<JupyterServer> {
    if (token.isCancellationRequested) throw new this.opts.vscode.CancellationError();
    const cached = this.cache.get(server.id);
    if (cached) return { ...cached.server, label: server.label || cached.server.label };
    const generation = this.cacheGeneration;
    const info = await this.startWithProgress(`Starting Jupyter server on ${server.label}…`, server.id, { noBrowser: true, workspace: this.defaultWorkspace() }, token);
    return this.cacheServer(info, info.boxId || server.id, server.label, generation);
  }

  provideCommands(_value: string | undefined, token: vscode.CancellationToken): JupyterServerCommand[] {
    return token.isCancellationRequested
      ? []
      : [{ label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL, description: 'Launch a new RSIBox GPU sandbox and attach directly to this notebook' }];
  }

  async handleCommand(command: JupyterServerCommand, token: vscode.CancellationToken): Promise<JupyterServer | undefined> {
    if (command.label !== CREATE_JUPYTER_SANDBOX_COMMAND_LABEL) return undefined;
    if (token.isCancellationRequested) throw new this.opts.vscode.CancellationError();
    const { vscode: vs } = this.opts;
    const gpus = this.opts.getOffers?.()?.gpus.offered ?? [];
    const items: Array<vscode.QuickPickItem & { accelerator?: string }> = [
      ...(gpus.length > 0 ? gpus : ['h100']).map((gpu) => ({
        label: `$(chip) ${gpu.toUpperCase()} GPU`,
        description: `Create new ${gpu.toUpperCase()} sandbox with Jupyter`,
        accelerator: gpu,
      })),
      { label: '$(vm) CPU Only', description: 'Create new CPU sandbox with Jupyter' },
    ];
    const picked = await vs.window.showQuickPick(items, { title: 'Create New RSIBox Sandbox for Jupyter', placeHolder: 'Select compute accelerator for the new Jupyter sandbox' });
    if (!picked) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the token can flip while the quick pick is open; TS keeps the stale narrowing
    if (token.isCancellationRequested) throw new vs.CancellationError();
    const rawName = await vs.window.showInputBox({
      title: 'Sandbox Name (optional)',
      prompt: 'Enter a name for the new RSIBox Jupyter sandbox, or press Enter for an auto-generated name',
      placeHolder: picked.accelerator ? `jupyter-${picked.accelerator}` : 'jupyter-cpu',
    });
    if (rawName === undefined) return undefined;
    const name = rawName.trim();
    const generation = this.cacheGeneration;
    const info = await this.startWithProgress(
      picked.accelerator ? `Creating ${picked.accelerator.toUpperCase()} RSIBox for Jupyter…` : 'Creating RSIBox for Jupyter…',
      undefined,
      { noBrowser: true, workspace: this.defaultWorkspace(), ...(picked.accelerator ? { accelerator: picked.accelerator } : {}), ...(name ? { name } : {}) },
      token,
    );
    const label = formatLabel(name || info.boxId.slice(0, 12), [picked.accelerator?.toUpperCase(), info.region && `[${info.region}]`, `Jupyter :${info.port}`]);
    const resolved = this.cacheServer(info, info.boxId, label, generation);
    this.changeEmitter.fire();
    this.opts.onBoxesChanged?.();
    return resolved;
  }

  async connectJupyter(box?: RsiboxBox): Promise<void> {
    const { vscode: vs } = this.opts;
    if (!vs.extensions.getExtension(JUPYTER_EXTENSION_ID)) {
      const choice = await vs.window.showWarningMessage(
        'The Microsoft Jupyter extension (ms-toolsai.jupyter) is required to attach RSIBox GPU kernels directly to local .ipynb notebooks.',
        'Install Jupyter Extension',
        ...(box?.state === 'running' ? ['Start & Copy URL'] : []),
      );
      if (choice === 'Install Jupyter Extension') {
        await vs.commands.executeCommand('workbench.extensions.installExtension', JUPYTER_EXTENSION_ID);
        if (await this.registerIfAvailable()) {
          void vs.window.showInformationMessage('Jupyter extension installed! Open any .ipynb notebook and select "RSIBox GPU Sandboxes" in the Kernel Picker.');
        }
      } else if (choice === 'Start & Copy URL' && box) {
        await this.warmBox(box);
      }
      return;
    }
    await this.registerIfAvailable();
    const hasNotebook = vs.window.activeNotebookEditor !== undefined;
    if (box) {
      if (box.state !== 'running') {
        void vs.window.showWarningMessage(`Box "${box.name || box.id.slice(0, 12)}" is ${box.state}; Jupyter kernels require a running Box.`);
      } else if ((await this.warmBox(box, hasNotebook)) && hasNotebook) {
        await vs.commands.executeCommand('notebook.selectKernel');
      }
      return;
    }
    if (hasNotebook || (await vs.window.showInformationMessage(
      'Open any local .ipynb notebook and click "Select Kernel" → "RSIBox GPU Sandboxes" to attach directly to a GPU kernel.',
      'Open Notebook Kernel Picker',
    )) === 'Open Notebook Kernel Picker') {
      await vs.commands.executeCommand('notebook.selectKernel');
    }
  }

  dispose(): void {
    for (const entry of this.cache.values()) void entry.info.close?.();
    this.cache.clear();
    this.collection?.dispose();
    this.collection = undefined;
    this.changeEmitter.dispose();
  }

  private defaultWorkspace(): string { return this.opts.getDefaultWorkspace?.().trim() || '/root/workspace'; }

  private cacheServer(info: JupyterConnectionInfo, id: string, label: string, generation: number): JupyterServer {
    if (generation !== this.cacheGeneration) {
      void info.close?.();
      throw new this.opts.vscode.CancellationError();
    }
    const prev = this.cache.get(id);
    if (prev && prev.info !== info) void prev.info.close?.();
    const server: JupyterServer = {
      id,
      label,
      connectionInformation: { baseUrl: this.opts.vscode.Uri.parse(info.url), token: info.token, headers: { Authorization: `token ${info.token}` } },
    };
    this.cache.set(id, { server, info });
    return server;
  }

  private startWithProgress(title: string, boxId: string | undefined, opts: JupyterStartOptions, outerToken?: vscode.CancellationToken): Promise<JupyterConnectionInfo> {
    const { vscode: vs } = this.opts;
    return Promise.resolve(vs.window.withProgress({ location: vs.ProgressLocation.Notification, title, cancellable: true }, async (progress, progressToken) => {
      const ac = new AbortController();
      const link = (t?: vscode.CancellationToken) => (t?.isCancellationRequested ? (ac.abort(), undefined) : t?.onCancellationRequested(() => ac.abort()));
      const subs = [link(progressToken), link(outerToken)];
      try {
        return await this.opts.client.startJupyter(boxId, opts, { signal: ac.signal, onLine: (message) => progress.report({ message }) });
      } catch (err) {
        if (ac.signal.aborted || outerToken?.isCancellationRequested || progressToken.isCancellationRequested) throw new vs.CancellationError();
        throw err;
      } finally {
        for (const d of subs) d?.dispose();
      }
    }));
  }

  private async warmBox(box: RsiboxBox, nonBlocking = false): Promise<boolean> {
    const { vscode: vs } = this.opts;
    const name = box.name || box.id.slice(0, 12);
    try {
      const resolved = await this.resolveJupyterServer({ id: box.id, label: formatJupyterServerLabel(box) }, NOOP_TOKEN);
      const ci = resolved.connectionInformation;
      const base = ci?.baseUrl.toString();
      const url = base && ci?.token ? `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(ci.token)}` : base;
      const notify = async () => {
        const action = await vs.window.showInformationMessage(`Jupyter server ready on ${name}. Select "RSIBox GPU Sandboxes" in any .ipynb Kernel Picker.`, 'Copy Tokenized URL', 'Open in Browser');
        if (action === 'Copy Tokenized URL' && url) {
          await vs.env.clipboard.writeText(url);
          void vs.window.showInformationMessage('Copied Jupyter URL to clipboard.');
        } else if (action === 'Open in Browser' && url) {
          await vs.env.openExternal(vs.Uri.parse(url));
        }
      };
      if (nonBlocking) void notify(); else await notify();
      return true;
    } catch (err) {
      // User-initiated cancellation is not a failure; do not raise an error toast.
      if (err instanceof vs.CancellationError) return false;
      void vs.window.showErrorMessage(`Failed to start Jupyter on ${name}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
