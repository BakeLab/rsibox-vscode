import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as vscode from 'vscode';
import {
  CREATE_JUPYTER_SANDBOX_COMMAND_LABEL,
  JUPYTER_EXTENSION_ID,
  RSIBOX_JUPYTER_COLLECTION_ID,
  RSIBOX_JUPYTER_COLLECTION_LABEL,
  RsiboxJupyterServerProvider,
  type JupyterCliClient,
  type JupyterExtensionApi,
  type JupyterExtensionHandle,
  type JupyterHostAdapter,
  type JupyterServerCollection,
  type JupyterServerProvider,
  type SimpleEventEmitter,
} from '../src/jupyterServerProvider';
import type { JupyterConnectionInfo, JupyterStartOptions, RsiboxBox, RsiboxProjectOffers } from '../src/parsers';

function makeBox(overrides: Partial<RsiboxBox> & { id: string }): RsiboxBox {
  return {
    name: '',
    state: 'running',
    stateReason: null,
    stateReasonCode: null,
    projectId: 'proj_1',
    network: 'gateway',
    allowedHosts: null,
    runtime: 'sandbox-vm',
    vcpus: 8,
    memoryMb: 32768,
    diskMb: 102400,
    accelerator: null,
    life: '4h',
    expiresMs: null,
    createdMs: 1_700_000_000_000,
    stateChangedMs: 1_700_000_000_000,
    terminatedMs: null,
    ...overrides,
  };
}

function makeFakeUri(value: string): vscode.Uri {
  return {
    scheme: value.startsWith('https:') ? 'https' : 'http',
    authority: new URL(value).host,
    path: new URL(value).pathname,
    query: new URL(value).search.replace(/^\?/, ''),
    fragment: '',
    fsPath: '',
    with: () => makeFakeUri(value),
    toString: () => value,
    toJSON: () => value,
  } as unknown as vscode.Uri;
}

function makeToken(cancelled = false): vscode.CancellationToken {
  return {
    isCancellationRequested: cancelled,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
}

class FakeEmitter<T> implements SimpleEventEmitter<T> {
  private readonly listeners = new Set<(e: T) => unknown>();
  fireCount = 0;

  readonly event: vscode.Event<T> = (listener) => {
    this.listeners.add(listener);
    return {
      dispose: () => {
        this.listeners.delete(listener);
      },
    };
  };

  fire(data: T): void {
    this.fireCount += 1;
    for (const listener of this.listeners) {
      listener(data);
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}

interface FakeHostState {
  jupyterExtension: JupyterExtensionHandle | undefined;
  activeNotebook: boolean;
  quickPickChoice: unknown;
  inputBoxChoice: string | undefined;
  warningChoice: string | undefined;
  infoChoice: string | undefined;
  executedCommands: Array<{ command: string; args: unknown[] }>;
  warnings: string[];
  infos: string[];
  errors: string[];
  copiedTexts: string[];
  openedUrls: string[];
  emitters: Array<FakeEmitter<unknown>>;
}

function createFakeHost(overrides?: Partial<FakeHostState>): { host: JupyterHostAdapter; state: FakeHostState } {
  const state: FakeHostState = {
    jupyterExtension: undefined,
    activeNotebook: false,
    quickPickChoice: undefined,
    inputBoxChoice: undefined,
    warningChoice: undefined,
    infoChoice: undefined,
    executedCommands: [],
    warnings: [],
    infos: [],
    errors: [],
    copiedTexts: [],
    openedUrls: [],
    emitters: [],
    ...overrides,
  };

  const host: JupyterHostAdapter = {
    parseUri: (value) => makeFakeUri(value),
    createEmitter: <T>() => {
      const em = new FakeEmitter<T>();
      state.emitters.push(em as FakeEmitter<unknown>);
      return em;
    },
    createCancellationError: () => Object.assign(new Error('Cancelled'), { name: 'CancellationError' }),
    getJupyterExtension: () => state.jupyterExtension,
    hasActiveNotebookEditor: () => state.activeNotebook,
    executeCommand: async <T = unknown>(command: string, ...args: unknown[]) => {
      state.executedCommands.push({ command, args });
      return undefined as T;
    },
    showQuickPick: async (items) => {
      if (typeof state.quickPickChoice === 'function') {
        return (state.quickPickChoice as (arr: readonly unknown[]) => unknown)(items) as never;
      }
      return state.quickPickChoice as never;
    },
    showInputBox: async () => state.inputBoxChoice,
    showInformationMessage: async <T extends string>(message: string) => {
      state.infos.push(message);
      return state.infoChoice as T | undefined;
    },
    showWarningMessage: async <T extends string>(message: string) => {
      state.warnings.push(message);
      return state.warningChoice as T | undefined;
    },
    showErrorMessage: async <T extends string>(message: string) => {
      state.errors.push(message);
      return undefined as T | undefined;
    },
    withProgress: async (_title, task) => task(() => undefined, makeToken(false)),
    copyToClipboard: async (text) => {
      state.copiedTexts.push(text);
    },
    openExternal: async (uri) => {
      state.openedUrls.push(uri.toString());
      return true;
    },
  };

  return { host, state };
}

describe('RsiboxJupyterServerProvider', () => {
  it('filters to running boxes, highlights port 8888 first, and formats GPU & region badges', async () => {
    const boxes: RsiboxBox[] = [
      makeBox({
        id: 'sb_stopped',
        name: 'old-gpu',
        state: 'terminated',
        region: 'us-east-1',
        accelerator: { model: 'h100', count: 1 },
        tunnels: [{ host: 'old.rsibox.ai', port: 8888 }],
      }),
      makeBox({
        id: 'sb_creating',
        name: 'booting',
        state: 'creating',
        region: 'us-west-2',
      }),
      makeBox({
        id: 'sb_cpu_plain',
        name: 'cpu-dev',
        state: 'running',
        createdMs: 1_700_000_005_000,
      }),
      makeBox({
        id: 'sb_gpu_no_8888',
        name: 'train-b200',
        state: 'running',
        region: 'eu-central-1',
        accelerator: { model: 'b200', count: 2 },
        createdMs: 1_700_000_002_000,
      }),
      makeBox({
        id: 'sb_gpu_8888',
        name: 'nb-h100',
        state: 'running',
        region: 'us-west-2',
        accelerator: { model: 'h100', count: 1 },
        tunnels: [{ host: 'abc123def456ghi789jkl012mn.rsibox.ai', port: 8888 }],
        createdMs: 1_700_000_001_000,
      }),
    ];

    const cli: JupyterCliClient = {
      listBoxes: async () => boxes,
      startJupyter: async () => {
        throw new Error('should not be called');
      },
    };

    const { host } = createFakeHost();
    const provider = new RsiboxJupyterServerProvider({ cli, host });
    const servers = await provider.provideJupyterServers(makeToken(false));

    assert.deepEqual(
      servers.map((s) => ({ id: s.id, label: s.label })),
      [
        { id: 'sb_gpu_8888', label: 'nb-h100 (H100 ×1 · [us-west-2] · Jupyter :8888)' },
        { id: 'sb_gpu_no_8888', label: 'train-b200 (B200 ×2 · [eu-central-1])' },
        { id: 'sb_cpu_plain', label: 'cpu-dev' },
      ],
    );
  });

  it('resolves connectionInformation with baseUrl, token, and Authorization header and caches until invalidated', async () => {
    let nowMs = 1_000_000;
    const startCalls: Array<{ boxId?: string; opts?: JupyterStartOptions }> = [];
    let tokenSeq = 0;

    const cli: JupyterCliClient = {
      listBoxes: async () => [makeBox({ id: 'sb_gpu_1', name: 'train-1', state: 'running' })],
      startJupyter: async (boxId, opts): Promise<JupyterConnectionInfo> => {
        tokenSeq += 1;
        startCalls.push({ boxId, opts });
        return {
          boxId: boxId ?? 'sb_gpu_1',
          url: 'https://01j9abc123def456ghi789jkl0.rsibox.ai',
          wsUrl: 'wss://01j9abc123def456ghi789jkl0.rsibox.ai',
          token: `tok_${tokenSeq}_hex256`,
          tunnelHost: '01j9abc123def456ghi789jkl0.rsibox.ai',
          port: 8888,
          region: 'us-west-2',
          workspace: '/root/workspace',
          created: false,
        };
      },
    };

    const { host, state } = createFakeHost();
    const provider = new RsiboxJupyterServerProvider({
      cli,
      host,
      cacheTtlMs: 60_000,
      now: () => nowMs,
    });

    const first = await provider.resolveJupyterServer(
      { id: 'sb_gpu_1', label: 'train-1 (H100 ×1)' },
      makeToken(false),
    );

    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].boxId, 'sb_gpu_1');
    assert.equal(startCalls[0].opts?.noBrowser, true);
    assert.equal(first.id, 'sb_gpu_1');
    assert.equal(first.connectionInformation?.baseUrl.toString(), 'https://01j9abc123def456ghi789jkl0.rsibox.ai');
    assert.equal(first.connectionInformation?.token, 'tok_1_hex256');
    assert.deepEqual(first.connectionInformation?.headers, {
      Authorization: 'token tok_1_hex256',
    });

    // Repeated call within TTL hits memory cache without spawning CLI again
    nowMs += 10_000;
    const second = await provider.resolveJupyterServer(
      { id: 'sb_gpu_1', label: 'train-1 (H100 ×1)' },
      makeToken(false),
    );
    assert.equal(startCalls.length, 1);
    assert.equal(second.connectionInformation?.token, 'tok_1_hex256');

    // Invalidate on box stop clears cached entry and notifies Jupyter picker
    const fireBefore = state.emitters[0].fireCount;
    provider.invalidateBox('sb_gpu_1');
    assert.equal(state.emitters[0].fireCount, fireBefore + 1);

    const third = await provider.resolveJupyterServer(
      { id: 'sb_gpu_1', label: 'train-1 (H100 ×1)' },
      makeToken(false),
    );
    assert.equal(startCalls.length, 2);
    assert.equal(third.connectionInformation?.token, 'tok_2_hex256');

    // TTL expiration also triggers a fresh CLI call
    nowMs += 61_000;
    const fourth = await provider.resolveJupyterServer(
      { id: 'sb_gpu_1', label: 'train-1 (H100 ×1)' },
      makeToken(false),
    );
    assert.equal(startCalls.length, 3);
    assert.equal(fourth.connectionInformation?.token, 'tok_3_hex256');
  });

  it('registers JupyterServerCollection and supports creating a new GPU sandbox from commandProvider', async () => {
    let activated = false;
    let registeredId = '';
    let registeredLabel = '';
    let registeredProvider: JupyterServerProvider | undefined;
    let createdCollection: JupyterServerCollection | undefined;
    let disposed = false;

    const fakeApi: JupyterExtensionApi = {
      createJupyterServerCollection: (id, label, serverProvider) => {
        registeredId = id;
        registeredLabel = label;
        registeredProvider = serverProvider;
        createdCollection = {
          id,
          label,
          dispose: () => {
            disposed = true;
          },
        };
        return createdCollection;
      },
    };

    const startCalls: Array<{ boxId?: string; opts?: JupyterStartOptions }> = [];
    let boxesChangedCount = 0;

    const cli: JupyterCliClient = {
      listBoxes: async () => [],
      startJupyter: async (boxId, opts) => {
        startCalls.push({ boxId, opts });
        return {
          boxId: 'sb_new_gpu',
          url: 'https://newgpu0123456789abcdefghij.rsibox.ai',
          wsUrl: 'wss://newgpu0123456789abcdefghij.rsibox.ai',
          token: 'new_sandbox_token_abc',
          tunnelHost: 'newgpu0123456789abcdefghij.rsibox.ai',
          port: 8888,
          region: 'us-east-1',
          workspace: '/root/workspace',
          created: true,
        };
      },
    };

    const offers: RsiboxProjectOffers = {
      project: 'ml-lab',
      gpus: { models: ['h100', 'b200'], classes: ['cuda'], offered: ['h100', 'b200'], perGpuLimits: [] },
      limits: {
        maxSandboxes: 5,
        maxAccelerators: 4,
        maxVcpus: 32,
        maxMemoryMb: 131072,
        maxLifeSeconds: 86400,
      },
    };

    const { host } = createFakeHost({
      jupyterExtension: {
        isActive: false,
        activate: async () => {
          activated = true;
          return fakeApi;
        },
      },
      quickPickChoice: (items: readonly unknown[]) => items[0], // picks H100 GPU
      inputBoxChoice: 'exp-h100',
    });

    const provider = new RsiboxJupyterServerProvider({
      cli,
      host,
      getOffers: () => offers,
      onBoxesChanged: () => {
        boxesChangedCount += 1;
      },
    });

    const registered = await provider.registerIfAvailable();
    assert.equal(registered, true);
    assert.equal(activated, true);
    assert.equal(registeredId, RSIBOX_JUPYTER_COLLECTION_ID);
    assert.equal(registeredLabel, RSIBOX_JUPYTER_COLLECTION_LABEL);
    assert.equal(registeredProvider, provider);
    assert.ok(createdCollection?.commandProvider);

    const commands = await createdCollection!.commandProvider!.provideCommands(undefined, makeToken(false));
    assert.ok(Array.isArray(commands) && commands.length === 1);
    assert.equal(commands[0].label, CREATE_JUPYTER_SANDBOX_COMMAND_LABEL);

    const createdServer = await createdCollection!.commandProvider!.handleCommand(commands[0], makeToken(false));
    assert.ok(createdServer);
    assert.equal(createdServer.id, 'sb_new_gpu');
    assert.equal(createdServer.label, 'exp-h100 (H100 · [us-east-1] · Jupyter :8888)');
    assert.equal(
      createdServer.connectionInformation?.baseUrl.toString(),
      'https://newgpu0123456789abcdefghij.rsibox.ai',
    );
    assert.equal(createdServer.connectionInformation?.token, 'new_sandbox_token_abc');
    assert.deepEqual(createdServer.connectionInformation?.headers, {
      Authorization: 'token new_sandbox_token_abc',
    });

    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].boxId, undefined);
    assert.equal(startCalls[0].opts?.accelerator, 'h100');
    assert.equal(startCalls[0].opts?.name, 'exp-h100');
    assert.equal(boxesChangedCount, 1);

    provider.dispose();
    assert.equal(disposed, true);
  });

  it('degrades gracefully when ms-toolsai.jupyter is absent and guides installation on connectJupyter', async () => {
    const cli: JupyterCliClient = {
      listBoxes: async () => [],
      startJupyter: async () => {
        throw new Error('should not be called');
      },
    };

    const { host, state } = createFakeHost({
      jupyterExtension: undefined,
      warningChoice: 'Install Jupyter Extension',
    });

    const provider = new RsiboxJupyterServerProvider({ cli, host });
    const registered = await provider.registerIfAvailable();
    assert.equal(registered, false);
    assert.equal(provider.isRegistered, false);

    await provider.connectJupyter();
    assert.equal(state.warnings.length, 1);
    assert.match(state.warnings[0], /ms-toolsai\.jupyter/);
    assert.deepEqual(state.executedCommands, [
      {
        command: 'workbench.extensions.installExtension',
        args: [JUPYTER_EXTENSION_ID],
      },
    ]);
  });

  it('opens native notebook.selectKernel when ms-toolsai.jupyter is installed and a notebook is active', async () => {
    const fakeApi: JupyterExtensionApi = {
      createJupyterServerCollection: (id, label) => ({
        id,
        label,
        dispose: () => undefined,
      }),
    };

    const cli: JupyterCliClient = {
      listBoxes: async () => [],
      startJupyter: async (boxId) => ({
        boxId: boxId ?? 'sb_1',
        url: 'https://demo.rsibox.ai',
        wsUrl: 'wss://demo.rsibox.ai',
        token: 'tok_demo',
        tunnelHost: 'demo.rsibox.ai',
        port: 8888,
        workspace: '/root/workspace',
        created: false,
      }),
    };

    const { host, state } = createFakeHost({
      jupyterExtension: {
        isActive: true,
        exports: fakeApi,
        activate: async () => fakeApi,
      },
      activeNotebook: true,
    });

    const provider = new RsiboxJupyterServerProvider({ cli, host });
    await provider.connectJupyter(makeBox({ id: 'sb_1', name: 'gpu-1', state: 'running' }));

    assert.equal(provider.isRegistered, true);
    assert.deepEqual(state.executedCommands, [
      { command: 'notebook.selectKernel', args: [] },
    ]);
  });

  it('evicts stopped boxes from connection cache when provideJupyterServers runs and returns undefined on cancelled command', async () => {
    let runningBoxes: RsiboxBox[] = [makeBox({ id: 'sb_ephemeral', name: 'temp-gpu', state: 'running' })];
    let startCount = 0;

    const cli: JupyterCliClient = {
      listBoxes: async () => runningBoxes,
      startJupyter: async (boxId) => {
        startCount += 1;
        return {
          boxId: boxId ?? 'sb_ephemeral',
          url: 'https://temp.rsibox.ai',
          wsUrl: 'wss://temp.rsibox.ai',
          token: `tok_${startCount}`,
          tunnelHost: 'temp.rsibox.ai',
          port: 8888,
          workspace: '/root/workspace',
          created: false,
        };
      },
    };

    const { host } = createFakeHost({
      jupyterExtension: {
        isActive: true,
        exports: {}, // missing createJupyterServerCollection
        activate: async () => ({}),
      },
      quickPickChoice: undefined, // user pressed Esc
    });

    const provider = new RsiboxJupyterServerProvider({ cli, host });
    assert.equal(await provider.registerIfAvailable(), false);

    // Populate cache
    await provider.resolveJupyterServer({ id: 'sb_ephemeral', label: 'temp-gpu' }, makeToken(false));
    assert.ok(provider.getCachedConnection('sb_ephemeral'));

    // Box stops -> next provideJupyterServers evicts its cache entry
    runningBoxes = [makeBox({ id: 'sb_ephemeral', name: 'temp-gpu', state: 'terminated' })];
    const servers = await provider.provideJupyterServers(makeToken(false));
    assert.deepEqual(servers, []);
    assert.equal(provider.getCachedConnection('sb_ephemeral'), undefined);

    // User dismissing QuickPick returns undefined (back to picker)
    const cmdRes = await provider.handleCommand(
      { label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL },
      makeToken(false),
    );
    assert.equal(cmdRes, undefined);
  });
});
