import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as vscode from 'vscode';
import {
  CREATE_JUPYTER_SANDBOX_COMMAND_LABEL,
  JUPYTER_EXTENSION_ID,
  RSIBOX_JUPYTER_COLLECTION_ID,
  RSIBOX_JUPYTER_COLLECTION_LABEL,
  RsiboxJupyterServerProvider,
  type JupyterExtensionApi,
  type JupyterSdkClient,
  type JupyterServerCollection,
} from '../src/jupyterServerProvider';
import type { JupyterConnectionInfo, JupyterStartOptions, RsiboxBox, RsiboxProjectOffers } from '../src/parsers';

const makeBox = (overrides: Partial<RsiboxBox> & { id: string }): RsiboxBox => ({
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
});

const makeInfo = (boxId: string, token: string, extra?: Partial<JupyterConnectionInfo>): JupyterConnectionInfo => ({
  boxId,
  url: 'http://127.0.0.1:49100',
  wsUrl: 'ws://127.0.0.1:49100',
  token,
  port: 8888,
  workspace: '/root/workspace',
  created: false,
  ...extra,
});

const TOKEN: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

function makeCancellableToken() {
  const listeners = new Set<(e: unknown) => unknown>();
  let cancelled = false;
  const token: vscode.CancellationToken = {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested: (listener) => {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
  };
  return {
    token,
    cancel: () => {
      cancelled = true;
      for (const listener of [...listeners]) {
        listener(undefined);
      }
    },
  };
}

function makeFakeVscode(opts?: {
  ext?: { isActive: boolean; exports?: unknown; activate(): Thenable<unknown> };
  activeNotebook?: boolean;
  pick?: (items: readonly unknown[]) => unknown;
  input?: string;
  warningChoice?: string;
}) {
  const executed: Array<{ command: string; args: unknown[] }> = [];
  const warnings: string[] = [];
  let emitterFires = 0;

  class FakeEmitter<T> {
    private readonly ls = new Set<(e: T) => unknown>();
    private isDisposed = false;
    readonly event: vscode.Event<T> = (l) => (this.ls.add(l), { dispose: () => { this.ls.delete(l); } });
    fire(v: T) {
      if (this.isDisposed) {
        throw new Error('EventEmitter fired after dispose');
      }
      emitterFires += 1;
      this.ls.forEach((l) => l(v));
    }
    dispose() {
      this.isDisposed = true;
      this.ls.clear();
    }
  }

  const vs = {
    Uri: { parse: (v: string) => ({ toString: () => v }) as unknown as vscode.Uri },
    EventEmitter: FakeEmitter,
    CancellationError: class extends Error { override name = 'CancellationError'; },
    ProgressLocation: { Notification: 15 },
    extensions: { getExtension: () => opts?.ext },
    commands: {
      executeCommand: async <T = unknown>(command: string, ...args: unknown[]) => {
        executed.push({ command, args });
        return undefined as T;
      },
    },
    window: {
      activeNotebookEditor: opts?.activeNotebook ? {} : undefined,
      showQuickPick: async (items: readonly unknown[]) => (opts?.pick ? opts.pick(items) : undefined),
      showInputBox: async () => opts?.input,
      showInformationMessage: async () => undefined,
      showWarningMessage: async <T extends string>(msg: string) => (warnings.push(msg), opts?.warningChoice as T | undefined),
      showErrorMessage: async () => undefined,
      withProgress: async (_o: unknown, task: (p: { report: () => void }, t: vscode.CancellationToken) => unknown) => task({ report: () => undefined }, TOKEN),
    },
    env: { clipboard: { writeText: async () => undefined }, openExternal: async () => true },
  } as unknown as typeof vscode;
  return { vs, executed, warnings, getFireCount: () => emitterFires };
}

describe('RsiboxJupyterServerProvider', () => {
  it('filters to running boxes, prioritizes GPU then newest, formats badges, and evicts stopped boxes', async () => {
    let boxes: RsiboxBox[] = [
      makeBox({ id: 'sb_stop', name: 'old', state: 'terminated', accelerator: { model: 'h100', count: 1 } }),
      makeBox({ id: 'sb_boot', name: 'booting', state: 'creating', region: 'us-west-2' }),
      makeBox({ id: 'sb_cpu', name: 'cpu-dev', createdMs: 3000 }),
      makeBox({ id: 'sb_b200', name: 'train-b200', region: 'eu-central-1', accelerator: { model: 'b200', count: 2 }, createdMs: 2000 }),
      makeBox({ id: 'sb_h100', name: 'nb-h100', region: 'us-west-2', accelerator: { model: 'h100', count: 1 }, createdMs: 1000 }),
    ];
    const client: JupyterSdkClient = {
      listBoxes: async () => boxes,
      startJupyter: async (id) => makeInfo(id ?? 'sb_b200', 'tok_ephemeral'),
    };
    const provider = new RsiboxJupyterServerProvider({ client, vscode: makeFakeVscode().vs });

    const servers = await provider.provideJupyterServers(TOKEN);
    assert.deepEqual(servers, [
      { id: 'sb_b200', label: 'train-b200 (B200 ×2 · [eu-central-1])' },
      { id: 'sb_h100', label: 'nb-h100 (H100 ×1 · [us-west-2])' },
      { id: 'sb_cpu', label: 'cpu-dev' },
    ]);

    await provider.resolveJupyterServer(servers[0]!, TOKEN);
    assert.ok(provider.getCachedConnection('sb_b200'));
    boxes = [makeBox({ id: 'sb_b200', name: 'train-b200', state: 'terminated' })];
    assert.deepEqual(await provider.provideJupyterServers(TOKEN), []);
    assert.equal(provider.getCachedConnection('sb_b200'), undefined);
  });

  it('resolves baseUrl/token/Authorization header, caches in memory, invalidates on stop & sign-out, and never logs tokens', async () => {
    const calls: Array<{ boxId?: string; opts?: JupyterStartOptions }> = [];
    const logs: string[] = [];
    let seq = 0;
    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_1', name: 'train-1' })],
      startJupyter: async (boxId, opts) => {
        seq += 1;
        calls.push({ boxId, opts });
        return makeInfo(boxId ?? 'sb_1', `secret_tok_${seq}`);
      },
    };
    const { vs, getFireCount } = makeFakeVscode();
    const provider = new RsiboxJupyterServerProvider({ client, vscode: vs, log: (l) => logs.push(l) });
    const req = { id: 'sb_1', label: 'train-1 (H100 ×1)' };

    const first = await provider.resolveJupyterServer(req, TOKEN);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.opts, { workspace: '/root/workspace' });
    assert.equal(first.connectionInformation?.baseUrl.toString(), 'http://127.0.0.1:49100');
    assert.equal(first.connectionInformation.token, 'secret_tok_1');
    assert.deepEqual(first.connectionInformation.headers, { Authorization: 'token secret_tok_1' });

    // Cache hit avoids redundant startJupyter
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_1');
    assert.equal(calls.length, 1);

    // Box stop invalidates single entry and notifies picker
    provider.invalidateBox('sb_1');
    assert.equal(getFireCount(), 1);
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_2');

    // Session invalidation clears all entries
    provider.invalidateAll();
    assert.equal(getFireCount(), 2);
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_3');
    assert.ok(logs.every((l) => !l.includes('secret_tok_')));
  });

  it('evicts unhealthy forwards in resolveJupyterServer, provideJupyterServers, and syncBoxes while preserving healthy ones', async () => {
    let seq = 0;
    const closed: string[] = [];
    const health = new Map<string, boolean>();
    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_keep' }), makeBox({ id: 'sb_drop' })],
      startJupyter: async (boxId) => {
        seq += 1;
        const id = boxId ?? 'sb_keep';
        const tag = `${id}_${seq}`;
        health.set(tag, true);
        return makeInfo(id, `tok_${seq}`, {
          isHealthy: () => health.get(tag) === true,
          close: async () => {
            health.set(tag, false);
            closed.push(tag);
          },
        });
      },
    };
    const { vs } = makeFakeVscode();
    const provider = new RsiboxJupyterServerProvider({ client, vscode: vs });

    await provider.resolveJupyterServer({ id: 'sb_keep', label: 'keep' }, TOKEN);
    await provider.resolveJupyterServer({ id: 'sb_drop', label: 'drop' }, TOKEN);

    // Routine syncBoxes keeps healthy running boxes alive and evicts stopped or unhealthy ones
    health.set('sb_drop_2', false);
    provider.syncBoxes([makeBox({ id: 'sb_keep', state: 'running' }), makeBox({ id: 'sb_drop', state: 'running' })]);
    assert.ok(provider.getCachedConnection('sb_keep'));
    assert.equal(provider.getCachedConnection('sb_drop'), undefined);
    assert.deepEqual(closed, ['sb_drop_2']);

    // resolveJupyterServer re-establishes when cached entry becomes unhealthy
    health.set('sb_keep_1', false);
    const recovered = await provider.resolveJupyterServer({ id: 'sb_keep', label: 'keep' }, TOKEN);
    assert.equal(recovered.connectionInformation?.token, 'tok_3');
    assert.deepEqual(closed, ['sb_drop_2', 'sb_keep_1']);

    // provideJupyterServers also evicts unhealthy cached entries
    health.set('sb_keep_3', false);
    await provider.provideJupyterServers(TOKEN);
    assert.equal(provider.getCachedConnection('sb_keep'), undefined);
    assert.deepEqual(closed, ['sb_drop_2', 'sb_keep_1', 'sb_keep_3']);
  });

  it('coalesces concurrent resolveJupyterServer calls without closing the active tunnel and isolates single-caller cancellation', async () => {
    let startCalls = 0;
    let closedCount = 0;
    let signalAborted = false;
    let release!: (info: JupyterConnectionInfo) => void;
    const startingSnapshots: string[][] = [];

    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_1' })],
      startJupyter: (_id, _opts, cb) => {
        startCalls += 1;
        cb?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        return new Promise<JupyterConnectionInfo>((resolve) => {
          release = resolve;
        });
      },
    };
    const { vs } = makeFakeVscode();
    const provider = new RsiboxJupyterServerProvider({
      client,
      vscode: vs,
      onStartingBoxesChanged: (ids) => startingSnapshots.push([...ids]),
    });

    const caller1 = makeCancellableToken();
    const caller2 = makeCancellableToken();
    const p1 = provider.resolveJupyterServer({ id: 'sb_1', label: 'label-1' }, caller1.token);
    const p2 = provider.resolveJupyterServer({ id: 'sb_1', label: 'label-2' }, caller2.token);

    assert.equal(startCalls, 1);
    assert.deepEqual(startingSnapshots, [['sb_1']]);

    // Cancelling caller 1 rejects caller 1 without aborting caller 2's shared start
    caller1.cancel();
    await assert.rejects(p1, vs.CancellationError);
    assert.equal(signalAborted, false);

    release(
      makeInfo('sb_1', 'shared_tok', {
        close: async () => {
          closedCount += 1;
        },
      }),
    );

    const res2 = await p2;
    assert.equal(res2.label, 'label-2');
    assert.equal(res2.connectionInformation?.token, 'shared_tok');
    assert.equal(closedCount, 0);
    assert.deepEqual(startingSnapshots, [['sb_1'], []]);
  });

  it('cancels a server resolution that straddles sign-out/project switch', async () => {
    let release: (info: JupyterConnectionInfo) => void = () => undefined;
    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_1' })],
      startJupyter: () => new Promise<JupyterConnectionInfo>((resolve) => { release = resolve; }),
    };
    const { vs } = makeFakeVscode();
    const provider = new RsiboxJupyterServerProvider({ client, vscode: vs });

    const pending = provider.resolveJupyterServer({ id: 'sb_1', label: 'sb_1' }, TOKEN);
    await new Promise((r) => setImmediate(r));
    provider.invalidateAll(); // e.g. sign-out while the bootstrap is still running
    release(makeInfo('sb_1', 'old_account_tok'));
    await assert.rejects(pending, vs.CancellationError);
    assert.equal(provider.getCachedConnection('sb_1'), undefined);
  });

  it('discards a box list returned after the session changed', async () => {
    let release: (boxes: RsiboxBox[]) => void = () => undefined;
    const client: JupyterSdkClient = {
      listBoxes: () => new Promise<RsiboxBox[]>((resolve) => { release = resolve; }),
      startJupyter: async () => makeInfo('sb_1', 'token'),
    };
    const provider = new RsiboxJupyterServerProvider({ client, vscode: makeFakeVscode().vs });
    const pending = provider.provideJupyterServers(TOKEN);
    provider.invalidateAll();
    release([makeBox({ id: 'sb_1' })]);
    assert.deepEqual(await pending, []);
  });

  it('treats user cancellation of "Start & Copy URL" as a no-op rather than an error', async () => {
    const errors: string[] = [];
    const { vs } = makeFakeVscode({ warningChoice: 'Start & Copy URL' });
    const cancelled: vscode.CancellationToken = { ...TOKEN, isCancellationRequested: true };
    Object.assign(vs.window, {
      showErrorMessage: async (m: string) => (errors.push(m), undefined),
      withProgress: async (_o: unknown, task: (p: { report: () => void }, t: vscode.CancellationToken) => unknown) =>
        task({ report: () => undefined }, cancelled),
    });
    const client: JupyterSdkClient = {
      listBoxes: async () => [],
      startJupyter: async (_id, _opts, cb) => {
        assert.equal(cb?.signal?.aborted, true);
        throw new DOMException('Aborted', 'AbortError');
      },
    };
    const provider = new RsiboxJupyterServerProvider({ client, vscode: vs });
    await provider.connectJupyter(makeBox({ id: 'sb_1', name: 'gpu-1' }));
    assert.deepEqual(errors, []);
  });

  it('fetches project offers on demand in handleCommand and omits hardcoded H100 when offered is empty', async () => {
    let seenItems: Array<{ label: string }> = [];
    let fetchedOffers = 0;
    const emptyOffers: RsiboxProjectOffers = {
      project: 'cpu-only',
      gpus: { models: [], classes: [], offered: [], perGpuLimits: [] },
      limits: { maxSandboxes: 5, maxAccelerators: 0, maxVcpus: 8, maxMemoryMb: 16384, maxLifeSeconds: 86400 },
    };
    const { vs } = makeFakeVscode({
      pick: (items) => {
        seenItems = items as Array<{ label: string }>;
        return undefined;
      },
    });
    const provider = new RsiboxJupyterServerProvider({
      client: {
        listBoxes: async () => [],
        getProjectOffers: async () => {
          fetchedOffers += 1;
          return emptyOffers;
        },
        startJupyter: async () => makeInfo('sb_cpu', 'tok'),
      },
      vscode: vs,
      getOffers: () => null,
    });

    await provider.handleCommand({ label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL }, TOKEN);
    assert.equal(fetchedOffers, 1);
    assert.deepEqual(
      seenItems.map((i) => i.label),
      ['$(vm) CPU Only'],
    );
  });

  it('registers collection, creates GPU sandbox via commandProvider, handles cancellation, and disposes cleanly', async () => {
    let collection: JupyterServerCollection | undefined;
    let disposed = false;
    let boxesChanged = 0;
    const calls: Array<{ boxId?: string; opts?: JupyterStartOptions }> = [];
    const fakeApi: JupyterExtensionApi = {
      createJupyterServerCollection: (id, label) => (collection = { id, label, dispose: () => { disposed = true; } }),
    };
    const offers: RsiboxProjectOffers = {
      project: 'ml',
      gpus: { models: ['h100'], classes: ['cuda'], offered: ['h100', 'b200'], perGpuLimits: [] },
      limits: { maxSandboxes: 5, maxAccelerators: 4, maxVcpus: 32, maxMemoryMb: 131072, maxLifeSeconds: 86400 },
    };
    let pickItem = true;
    const { vs } = makeFakeVscode({
      ext: { isActive: false, activate: async () => fakeApi },
      pick: (items) => (pickItem ? items[0] : undefined),
      input: 'exp-h100',
    });
    const provider = new RsiboxJupyterServerProvider({
      client: {
        listBoxes: async () => [],
        startJupyter: async (boxId, opts) => {
          calls.push({ boxId, opts });
          return makeInfo('sb_new', 'tok_new', { region: 'us-east-1', created: true });
        },
      },
      vscode: vs,
      getOffers: () => offers,
      onBoxesChanged: () => { boxesChanged += 1; },
    });

    assert.equal(await provider.registerIfAvailable(), true);
    assert.equal(collection?.id, RSIBOX_JUPYTER_COLLECTION_ID);
    assert.equal(collection.label, RSIBOX_JUPYTER_COLLECTION_LABEL);

    const cmds = await collection.commandProvider!.provideCommands(undefined, TOKEN);
    assert.equal(Array.isArray(cmds) && cmds[0]?.label, CREATE_JUPYTER_SANDBOX_COMMAND_LABEL);

    const created = await collection.commandProvider!.handleCommand((cmds as Array<{ label: string }>)[0]!, TOKEN);
    assert.equal(created?.id, 'sb_new');
    assert.equal(created.label, 'exp-h100 (H100 · [us-east-1] · Jupyter :8888)');
    assert.deepEqual(created.connectionInformation?.headers, { Authorization: 'token tok_new' });
    assert.deepEqual(calls[0], { boxId: undefined, opts: { workspace: '/root/workspace', accelerator: 'h100', name: 'exp-h100' } });
    assert.equal(boxesChanged, 1);

    pickItem = false;
    assert.equal(await provider.handleCommand({ label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL }, TOKEN), undefined);
    provider.dispose();
    assert.equal(disposed, true);
  });

  it('degrades cleanly when ms-toolsai.jupyter is absent and opens notebook.selectKernel when installed', async () => {
    const client: JupyterSdkClient = { listBoxes: async () => [], startJupyter: async (id) => makeInfo(id ?? 'sb_1', 'tok_1') };

    const missing = makeFakeVscode({ warningChoice: 'Install Jupyter Extension' });
    const pMissing = new RsiboxJupyterServerProvider({ client, vscode: missing.vs });
    assert.equal(await pMissing.registerIfAvailable(), false);
    await pMissing.connectJupyter();
    assert.match(missing.warnings[0] ?? '', /ms-toolsai\.jupyter/);
    assert.deepEqual(missing.executed, [{ command: 'workbench.extensions.installExtension', args: [JUPYTER_EXTENSION_ID] }]);

    const badApi = makeFakeVscode({ ext: { isActive: true, exports: {}, activate: async () => ({}) } });
    assert.equal(await new RsiboxJupyterServerProvider({ client, vscode: badApi.vs }).registerIfAvailable(), false);

    const api: JupyterExtensionApi = { createJupyterServerCollection: (id, label) => ({ id, label, dispose: () => undefined }) };
    const installed = makeFakeVscode({ ext: { isActive: true, exports: api, activate: async () => api }, activeNotebook: true });
    const pReady = new RsiboxJupyterServerProvider({ client, vscode: installed.vs });
    await pReady.connectJupyter(makeBox({ id: 'sb_1', name: 'gpu-1' }));
    assert.equal(pReady.isRegistered, true);
    assert.deepEqual(installed.executed, [{ command: 'notebook.selectKernel', args: [] }]);
  });

  it('closes underlying port forwards, aborts in-flight starts, and guards emitter fires after dispose()', async () => {
    const closed: string[] = [];
    let inFlightAborted = false;
    let releaseInFlight: (info: JupyterConnectionInfo) => void = () => undefined;
    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_a' }), makeBox({ id: 'sb_b' }), makeBox({ id: 'sb_c' })],
      startJupyter: async (id, _opts, cb) => {
        const boxId = id ?? 'sb_a';
        if (boxId === 'sb_c') {
          cb?.signal?.addEventListener('abort', () => {
            inFlightAborted = true;
          });
          return new Promise<JupyterConnectionInfo>((resolve) => {
            releaseInFlight = resolve;
          });
        }
        return makeInfo(boxId, 'tok_close', {
          close: async () => { closed.push(boxId); },
        });
      },
    };
    const { vs } = makeFakeVscode();
    const provider = new RsiboxJupyterServerProvider({ client, vscode: vs });
    await provider.resolveJupyterServer({ id: 'sb_a', label: 'a' }, TOKEN);
    await provider.resolveJupyterServer({ id: 'sb_b', label: 'b' }, TOKEN);
    const pendingC = provider.resolveJupyterServer({ id: 'sb_c', label: 'c' }, TOKEN);

    provider.invalidateBox('sb_a');
    assert.deepEqual(closed, ['sb_a']);

    provider.dispose();
    assert.equal(inFlightAborted, true);
    assert.deepEqual(closed, ['sb_a', 'sb_b']);

    // Post-dispose mutations must not throw or fire the disposed EventEmitter
    assert.doesNotThrow(() => {
      provider.invalidateAll();
      provider.invalidateBox('sb_b');
      provider.notifyServersChanged();
      provider.syncBoxes([]);
      provider.dispose();
    });

    // Late resolution of an in-flight start after dispose closes its forward and rejects
    releaseInFlight(
      makeInfo('sb_c', 'late_tok', {
        close: async () => { closed.push('sb_c'); },
      }),
    );
    await assert.rejects(pendingC, vs.CancellationError);
    assert.deepEqual(closed, ['sb_a', 'sb_b', 'sb_c']);
    await assert.rejects(provider.resolveJupyterServer({ id: 'sb_a', label: 'a' }, TOKEN), vs.CancellationError);
  });
});
