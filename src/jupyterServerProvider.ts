import type * as vscode from 'vscode';
import {
  formatAccelerator,
  type JupyterConnectionInfo,
  type JupyterStartOptions,
  type RsiboxBox,
  type RsiboxProjectOffers,
} from './parsers';

export const JUPYTER_EXTENSION_ID = 'ms-toolsai.jupyter';
export const RSIBOX_JUPYTER_COLLECTION_ID = 'rsibox-gpu';
export const RSIBOX_JUPYTER_COLLECTION_LABEL = 'RSIBox GPU Sandboxes';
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
  getProjectOffers?(slug?: string, signal?: AbortSignal): Promise<RsiboxProjectOffers>;
  startJupyter(boxId?: string, opts?: JupyterStartOptions, callbacks?: { onLine?: (line: string) => void; signal?: AbortSignal }): Promise<JupyterConnectionInfo>;
}
export interface RsiboxJupyterProviderOptions {
  client: JupyterSdkClient;
  vscode: typeof vscode;
  log?: (line: string) => void;
  getOffers?: () => RsiboxProjectOffers | null;
  getDefaultWorkspace?: () => string;
  onBoxesChanged?: () => void;
  onStartingBoxesChanged?: (boxIds: string[]) => void;
}

interface InFlightResolve {
  generation: number;
  boxGeneration: number;
  promise: Promise<JupyterServer>;
  activeCallers: number;
  abort: () => void;
}

const formatLabel = (name: string, parts: Array<string | null | undefined | false>): string => {
  const details = parts.filter((p): p is string => Boolean(p));
  return details.length > 0 ? `${name} (${details.join(' · ')})` : name;
};

export const formatJupyterServerLabel = (box: RsiboxBox): string =>
  formatLabel(box.name || box.id.slice(0, 12), [
    formatAccelerator(box.accelerator),
    box.region && `[${box.region}]`,
  ]);

const NOOP_TOKEN: vscode.CancellationToken = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };

export class RsiboxJupyterServerProvider
  implements JupyterServerProvider, JupyterServerCommandProvider, vscode.Disposable
{
  private readonly changeEmitter: vscode.EventEmitter<void>;
  private readonly cache = new Map<string, { server: JupyterServer; info: JupyterConnectionInfo }>();
  private readonly boxGenerations = new Map<string, number>();
  private readonly inFlight = new Map<string, InFlightResolve>();
  private collection: JupyterServerCollection | undefined;
  private registering: Promise<boolean> | null = null;
  // Bumped by invalidateAll() / dispose(); a server start that began before an invalidation
  // (sign-out, project/API switch) must not repopulate the cache with its stale token.
  private cacheGeneration = 0;
  private disposed = false;
  readonly onDidChangeServers: vscode.Event<void>;

  constructor(private readonly opts: RsiboxJupyterProviderOptions) {
    this.changeEmitter = new opts.vscode.EventEmitter<void>();
    this.onDidChangeServers = this.changeEmitter.event;
  }

  get isRegistered(): boolean { return this.collection !== undefined; }
  getCachedConnection(boxId: string): JupyterConnectionInfo | undefined { return this.cache.get(boxId)?.info; }

  invalidateBox(boxId: string): void {
    this.boxGenerations.set(boxId, (this.boxGenerations.get(boxId) ?? 0) + 1);
    const flight = this.inFlight.get(boxId);
    if (flight) {
      this.inFlight.delete(boxId);
      flight.abort();
      this.notifyStartingBoxes();
    }
    const prev = this.cache.get(boxId);
    this.cache.delete(boxId);
    void prev?.info.close?.();
    this.fireServersChanged();
  }

  invalidateAll(): void {
    this.cacheGeneration += 1;
    if (this.inFlight.size > 0) {
      for (const flight of this.inFlight.values()) flight.abort();
      this.inFlight.clear();
      this.notifyStartingBoxes();
    }
    for (const entry of this.cache.values()) void entry.info.close?.();
    this.cache.clear();
    this.fireServersChanged();
  }

  syncBoxes(boxes: RsiboxBox[]): void {
    if (this.disposed) return;
    const runningIds = new Set(boxes.filter((b) => b.state === 'running').map((b) => b.id));
    for (const [id, entry] of this.cache.entries()) {
      if (!runningIds.has(id) || !this.isEntryHealthy(entry.info)) {
        this.cache.delete(id);
        void entry.info.close?.();
      }
    }
    this.fireServersChanged();
  }

  notifyServersChanged(): void { this.fireServersChanged(); }

  async registerIfAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.collection) return true;
    if (this.registering) return this.registering;
    const { vscode: vs, log } = this.opts;
    this.registering = (async () => {
      const ext = vs.extensions.getExtension(JUPYTER_EXTENSION_ID);
      if (!ext) { log?.(`[jupyter] ${JUPYTER_EXTENSION_ID} not installed; skipping.`); return false; }
      try {
        const api = (ext.isActive ? ext.exports : await ext.activate()) as Partial<JupyterExtensionApi> | undefined;
        if (this.disposed) return false;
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
    if (this.disposed || token.isCancellationRequested) return [];
    const generation = this.cacheGeneration;
    let boxes: RsiboxBox[];
    try { boxes = await this.opts.client.listBoxes(); } catch (err) {
      this.opts.log?.(`[jupyter] Failed to list boxes: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the token or disposed flag can flip during the await above
    if (this.disposed || token.isCancellationRequested) return [];
    if (generation !== this.cacheGeneration) return [];
    const running = boxes.filter((b) => b.state === 'running');
    const runningIds = new Set(running.map((b) => b.id));
    for (const [id, entry] of this.cache.entries()) {
      if (!runningIds.has(id) || !this.isEntryHealthy(entry.info)) {
        this.cache.delete(id);
        void entry.info.close?.();
      }
    }
    running.sort((a, b) => {
      const byGpu = Number(b.accelerator !== null) - Number(a.accelerator !== null);
      return byGpu !== 0 ? byGpu : b.createdMs - a.createdMs;
    });
    return running.map((box) => ({ id: box.id, label: formatJupyterServerLabel(box) }));
  }

  resolveJupyterServer(server: JupyterServer, token: vscode.CancellationToken): Promise<JupyterServer> {
    if (this.disposed || token.isCancellationRequested) {
      return Promise.reject(new this.opts.vscode.CancellationError());
    }
    const cached = this.cache.get(server.id);
    if (cached) {
      if (this.isEntryHealthy(cached.info)) {
        return Promise.resolve({ ...cached.server, label: server.label || cached.server.label });
      }
      this.cache.delete(server.id);
      void cached.info.close?.();
    }

    const generation = this.cacheGeneration;
    const boxGeneration = this.boxGenerations.get(server.id) ?? 0;
    let flight = this.inFlight.get(server.id);
    if (!flight || flight.generation !== generation || flight.boxGeneration !== boxGeneration) {
      const ac = new AbortController();
      const entry: InFlightResolve = {
        generation,
        boxGeneration,
        promise: Promise.resolve(server),
        activeCallers: 0,
        abort: () => ac.abort(),
      };
      entry.promise = this.startWithProgress(
        `Starting Jupyter server on ${server.label}…`,
        server.id,
        { workspace: this.defaultWorkspace() },
        ac,
      )
        .then((info) => this.cacheServer(info, info.boxId || server.id, server.label, generation, boxGeneration))
        .finally(() => {
          if (this.inFlight.get(server.id) === entry) {
            this.inFlight.delete(server.id);
            this.notifyStartingBoxes();
          }
        });
      // Prevent unhandled rejection if every waiting caller cancels before startJupyter settles.
      void entry.promise.catch(() => undefined);
      this.inFlight.set(server.id, entry);
      this.notifyStartingBoxes();
      flight = entry;
    }

    return this.awaitFlight(flight, server.label, token);
  }

  provideCommands(_value: string | undefined, token: vscode.CancellationToken): JupyterServerCommand[] {
    return this.disposed || token.isCancellationRequested
      ? []
      : [{ label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL, description: 'Launch a new RSIBox GPU sandbox and attach directly to this notebook' }];
  }

  async handleCommand(command: JupyterServerCommand, token: vscode.CancellationToken): Promise<JupyterServer | undefined> {
    if (command.label !== CREATE_JUPYTER_SANDBOX_COMMAND_LABEL) return undefined;
    if (this.disposed || token.isCancellationRequested) throw new this.opts.vscode.CancellationError();
    const { vscode: vs } = this.opts;

    let offers = this.opts.getOffers?.() ?? null;
    if (offers === null && typeof this.opts.client.getProjectOffers === 'function') {
      try {
        offers = await this.opts.client.getProjectOffers();
      } catch (err) {
        this.opts.log?.(
          `[jupyter] Could not fetch project offers: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- token or disposed flag can flip during await
      if (this.disposed || token.isCancellationRequested) throw new vs.CancellationError();
    }

    const gpuChoices = offers !== null ? offers.gpus.offered : ['h100'];
    const items: Array<vscode.QuickPickItem & { accelerator?: string }> = [
      ...gpuChoices.map((gpu) => ({
        label: `$(chip) ${gpu.toUpperCase()} GPU`,
        description: `Create new ${gpu.toUpperCase()} sandbox with Jupyter`,
        accelerator: gpu,
      })),
      { label: '$(vm) CPU Only', description: 'Create new CPU sandbox with Jupyter' },
    ];
    const picked = await vs.window.showQuickPick(items, { title: 'Create New RSIBox Sandbox for Jupyter', placeHolder: 'Select compute accelerator for the new Jupyter sandbox' });
    if (!picked) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the token can flip while the quick pick is open; TS keeps the stale narrowing
    if (this.disposed || token.isCancellationRequested) throw new vs.CancellationError();
    const rawName = await vs.window.showInputBox({
      title: 'Sandbox Name (optional)',
      prompt: 'Enter a name for the new RSIBox Jupyter sandbox, or press Enter for an auto-generated name',
      placeHolder: picked.accelerator ? `jupyter-${picked.accelerator}` : 'jupyter-cpu',
    });
    if (rawName === undefined) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- token can flip while the input box is open
    if (this.disposed || token.isCancellationRequested) throw new vs.CancellationError();
    const name = rawName.trim();
    const generation = this.cacheGeneration;
    const ac = new AbortController();
    const outerSub = token.onCancellationRequested(() => ac.abort());
    let info: JupyterConnectionInfo;
    try {
      info = await this.startWithProgress(
        picked.accelerator ? `Creating ${picked.accelerator.toUpperCase()} RSIBox for Jupyter…` : 'Creating RSIBox for Jupyter…',
        undefined,
        { workspace: this.defaultWorkspace(), ...(picked.accelerator ? { accelerator: picked.accelerator } : {}), ...(name ? { name } : {}) },
        ac,
      );
    } finally {
      outerSub.dispose();
    }
    const label = formatLabel(name || info.boxId.slice(0, 12), [picked.accelerator?.toUpperCase(), info.region && `[${info.region}]`, `Jupyter :${info.port}`]);
    const boxGeneration = this.boxGenerations.get(info.boxId) ?? 0;
    const resolved = this.cacheServer(info, info.boxId, label, generation, boxGeneration);
    this.fireServersChanged();
    this.opts.onBoxesChanged?.();
    return resolved;
  }

  async connectJupyter(box?: RsiboxBox): Promise<void> {
    if (this.disposed) return;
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
    if (this.disposed) return;
    this.disposed = true;
    this.cacheGeneration += 1;
    if (this.inFlight.size > 0) {
      for (const flight of this.inFlight.values()) flight.abort();
      this.inFlight.clear();
      this.notifyStartingBoxes();
    }
    for (const entry of this.cache.values()) void entry.info.close?.();
    this.cache.clear();
    this.collection?.dispose();
    this.collection = undefined;
    this.changeEmitter.dispose();
  }

  private defaultWorkspace(): string { return this.opts.getDefaultWorkspace?.().trim() || '/root/workspace'; }

  private isEntryHealthy(info: JupyterConnectionInfo): boolean {
    if (!info.isHealthy) return true;
    try {
      return info.isHealthy();
    } catch {
      return false;
    }
  }

  private fireServersChanged(): void {
    if (!this.disposed) {
      this.changeEmitter.fire();
    }
  }

  private notifyStartingBoxes(): void {
    this.opts.onStartingBoxesChanged?.(Array.from(this.inFlight.keys()));
  }

  private awaitFlight(
    flight: InFlightResolve,
    label: string,
    token: vscode.CancellationToken,
  ): Promise<JupyterServer> {
    const { vscode: vs } = this.opts;
    if (this.disposed || token.isCancellationRequested) {
      return Promise.reject(new vs.CancellationError());
    }
    flight.activeCallers += 1;
    return new Promise<JupyterServer>((resolve, reject) => {
      let done = false;
      const finishCaller = (): boolean => {
        if (done) return false;
        done = true;
        sub.dispose();
        flight.activeCallers = Math.max(0, flight.activeCallers - 1);
        return true;
      };
      const sub = token.onCancellationRequested(() => {
        if (!finishCaller()) return;
        if (flight.activeCallers === 0) {
          flight.abort();
        }
        reject(new vs.CancellationError());
      });
      flight.promise.then(
        (resolved) => {
          if (!finishCaller()) return;
          resolve({ ...resolved, label: label || resolved.label });
        },
        (err: unknown) => {
          if (!finishCaller()) return;
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  }

  private cacheServer(
    info: JupyterConnectionInfo,
    id: string,
    label: string,
    generation: number,
    boxGeneration: number,
  ): JupyterServer {
    if (
      this.disposed ||
      generation !== this.cacheGeneration ||
      boxGeneration !== (this.boxGenerations.get(id) ?? 0)
    ) {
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

  private startWithProgress(
    title: string,
    boxId: string | undefined,
    opts: JupyterStartOptions,
    ac: AbortController,
  ): Promise<JupyterConnectionInfo> {
    const { vscode: vs } = this.opts;
    return Promise.resolve(vs.window.withProgress({ location: vs.ProgressLocation.Notification, title, cancellable: true }, async (progress, progressToken) => {
      const sub = progressToken.isCancellationRequested
        ? (ac.abort(), undefined)
        : progressToken.onCancellationRequested(() => ac.abort());
      try {
        return await this.opts.client.startJupyter(boxId, opts, { signal: ac.signal, onLine: (message) => progress.report({ message }) });
      } catch (err) {
        if (ac.signal.aborted || progressToken.isCancellationRequested) throw new vs.CancellationError();
        throw err;
      } finally {
        sub?.dispose();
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
