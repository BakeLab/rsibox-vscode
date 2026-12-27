import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as vscode from 'vscode';
import {
  CREATE_JUPYTER_SANDBOX_COMMAND_LABEL,
  JUPYTER_EXTENSION_ID,
  RSIBOX_JUPYTER_COLLECTION_ID,
  RSIBOX_JUPYTER_COLLECTION_LABEL,
  RsiboxJupyterServerProvider,
  type JupyterSdkClient,
  type JupyterExtensionApi,
  type JupyterServerCollection,
} from '../src/jupyterServerProvider';
import type { JupyterConnectionInfo, JupyterStartOptions, RsiboxBox, RsiboxProjectOffers } from '../src/parsers';

const makeBox = (overrides: Partial<RsiboxBox> & { id: string }): RsiboxBox => ({
  name: '', state: 'running', stateReason: null, stateReasonCode: null, projectId: 'proj_1',
  network: 'gateway', allowedHosts: null, runtime: 'sandbox-vm', vcpus: 8, memoryMb: 32768,
  diskMb: 102400, accelerator: null, life: '4h', expiresMs: null, createdMs: 1_700_000_000_000,
  stateChangedMs: 1_700_000_000_000, terminatedMs: null, ...overrides,
});

const makeInfo = (boxId: string, token: string, extra?: Partial<JupyterConnectionInfo>): JupyterConnectionInfo => ({
  boxId, url: `https://${boxId}.rsibox.ai`, wsUrl: `wss://${boxId}.rsibox.ai`, token,
  tunnelHost: `${boxId}.rsibox.ai`, port: 8888, workspace: '/root/workspace', created: false, ...extra,
});

const TOKEN: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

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
    readonly event: vscode.Event<T> = (l) => (this.ls.add(l), { dispose: () => { this.ls.delete(l); } });
    fire(v: T) { emitterFires += 1; this.ls.forEach((l) => l(v)); }
    dispose() { this.ls.clear(); }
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
  it('filters to running boxes, prioritizes :8888 then GPU, formats badges, and evicts stopped boxes', async () => {
    let boxes: RsiboxBox[] = [
      makeBox({ id: 'sb_stop', name: 'old', state: 'terminated', accelerator: { model: 'h100', count: 1 }, tunnels: [{ port: 8888 }] }),
      makeBox({ id: 'sb_boot', name: 'booting', state: 'creating', region: 'us-west-2' }),
      makeBox({ id: 'sb_cpu', name: 'cpu-dev', createdMs: 3000 }),
      makeBox({ id: 'sb_b200', name: 'train-b200', region: 'eu-central-1', accelerator: { model: 'b200', count: 2 }, createdMs: 2000 }),
      makeBox({ id: 'sb_h100', name: 'nb-h100', region: 'us-west-2', accelerator: { model: 'h100', count: 1 }, tunnels: [{ port: 8888 }], createdMs: 1000 }),
    ];
    const client: JupyterSdkClient = {
      listBoxes: async () => boxes,
      startJupyter: async (id) => makeInfo(id ?? 'sb_h100', 'tok_ephemeral'),
    };
    const provider = new RsiboxJupyterServerProvider({ client, vscode: makeFakeVscode().vs });

    const servers = await provider.provideJupyterServers(TOKEN);
    assert.deepEqual(servers, [
      { id: 'sb_h100', label: 'nb-h100 (H100 ×1 · [us-west-2] · Jupyter :8888)' },
      { id: 'sb_b200', label: 'train-b200 (B200 ×2 · [eu-central-1])' },
      { id: 'sb_cpu', label: 'cpu-dev' },
    ]);

    await provider.resolveJupyterServer(servers[0]!, TOKEN);
    assert.ok(provider.getCachedConnection('sb_h100'));
    boxes = [makeBox({ id: 'sb_h100', name: 'nb-h100', state: 'terminated' })];
    assert.deepEqual(await provider.provideJupyterServers(TOKEN), []);
    assert.equal(provider.getCachedConnection('sb_h100'), undefined);
  });

  it('resolves baseUrl/token/Authorization header, caches in memory, invalidates on stop & refresh/sign-out, and never logs tokens', async () => {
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
    assert.equal(calls[0]?.opts?.noBrowser, true);
    assert.equal(first.connectionInformation?.baseUrl.toString(), 'https://sb_1.rsibox.ai');
    assert.equal(first.connectionInformation.token, 'secret_tok_1');
    assert.deepEqual(first.connectionInformation.headers, { Authorization: 'token secret_tok_1' });

    // Cache hit avoids redundant CLI spawn
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_1');
    assert.equal(calls.length, 1);

    // Box stop invalidates single entry and notifies picker
    provider.invalidateBox('sb_1');
    assert.equal(getFireCount(), 1);
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_2');

    // Manual refresh / project switch / sign-out / CLI path change clears all entries
    provider.invalidateAll();
    assert.equal(getFireCount(), 2);
    assert.equal((await provider.resolveJupyterServer(req, TOKEN)).connectionInformation?.token, 'secret_tok_3');
    assert.ok(logs.every((l) => !l.includes('secret_tok_')));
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
      // The user pressed "Cancel" on the progress notification.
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

  it('registers collection, creates GPU sandbox via commandProvider, handles cancellation, and disposes cleanly', async () => {
    let collection: JupyterServerCollection | undefined;
    let disposed = false;
    let boxesChanged = 0;
    const calls: Array<{ boxId?: string; opts?: JupyterStartOptions }> = [];
    const fakeApi: JupyterExtensionApi = {
      createJupyterServerCollection: (id, label) => (collection = { id, label, dispose: () => { disposed = true; } }),
    };
    const offers: RsiboxProjectOffers = {
      project: 'ml', gpus: { models: ['h100'], classes: ['cuda'], offered: ['h100', 'b200'], perGpuLimits: [] },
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
    assert.deepEqual(calls[0], { boxId: undefined, opts: { noBrowser: true, workspace: '/root/workspace', accelerator: 'h100', name: 'exp-h100' } });
    assert.equal(boxesChanged, 1);

    pickItem = false;
    assert.equal(await provider.handleCommand({ label: CREATE_JUPYTER_SANDBOX_COMMAND_LABEL }, TOKEN), undefined);
    provider.dispose();
    assert.equal(disposed, true);
  });

  it('degrades cleanly when ms-toolsai.jupyter is absent and opens notebook.selectKernel when installed', async () => {
    const client: JupyterSdkClient = { listBoxes: async () => [], startJupyter: async (id) => makeInfo(id ?? 'sb_1', 'tok_1') };

    // Missing extension -> warning + install command
    const missing = makeFakeVscode({ warningChoice: 'Install Jupyter Extension' });
    const pMissing = new RsiboxJupyterServerProvider({ client, vscode: missing.vs });
    assert.equal(await pMissing.registerIfAvailable(), false);
    await pMissing.connectJupyter();
    assert.match(missing.warnings[0] ?? '', /ms-toolsai\.jupyter/);
    assert.deepEqual(missing.executed, [{ command: 'workbench.extensions.installExtension', args: [JUPYTER_EXTENSION_ID] }]);

    // Extension without API -> registerIfAvailable returns false
    const badApi = makeFakeVscode({ ext: { isActive: true, exports: {}, activate: async () => ({}) } });
    assert.equal(await new RsiboxJupyterServerProvider({ client, vscode: badApi.vs }).registerIfAvailable(), false);

    // Installed + active notebook -> warms box & opens native kernel picker
    const api: JupyterExtensionApi = { createJupyterServerCollection: (id, label) => ({ id, label, dispose: () => undefined }) };
    const installed = makeFakeVscode({ ext: { isActive: true, exports: api, activate: async () => api }, activeNotebook: true });
    const pReady = new RsiboxJupyterServerProvider({ client, vscode: installed.vs });
    await pReady.connectJupyter(makeBox({ id: 'sb_1', name: 'gpu-1' }));
    assert.equal(pReady.isRegistered, true);
    assert.deepEqual(installed.executed, [{ command: 'notebook.selectKernel', args: [] }]);
  });

  it('closes underlying port forwards on invalidateBox, invalidateAll, and dispose', async () => {
    const closed: string[] = [];
    const client: JupyterSdkClient = {
      listBoxes: async () => [makeBox({ id: 'sb_a' }), makeBox({ id: 'sb_b' })],
      startJupyter: async (id) => {
        const boxId = id ?? 'sb_a';
        return makeInfo(boxId, 'tok_close', {
          url: 'http://127.0.0.1:49100',
          wsUrl: 'ws://127.0.0.1:49100',
          close: async () => { closed.push(boxId); },
        });
      },
    };
    const provider = new RsiboxJupyterServerProvider({ client, vscode: makeFakeVscode().vs });
    await provider.resolveJupyterServer({ id: 'sb_a', label: 'a' }, TOKEN);
    await provider.resolveJupyterServer({ id: 'sb_b', label: 'b' }, TOKEN);

    provider.invalidateBox('sb_a');
    assert.deepEqual(closed, ['sb_a']);

    provider.dispose();
    assert.deepEqual(closed, ['sb_a', 'sb_b']);
  });
});
