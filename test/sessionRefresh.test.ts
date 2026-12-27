import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type * as vscode from 'vscode';
import { RsiboxClient, type SandboxResponse } from '@rsibox/sdk';
import type { ControlCenterState } from '../src/controlCenterView';
import { RsiboxJupyterServerProvider } from '../src/jupyterServerProvider';
import { RsiboxSdkClient } from '../src/sdkClient';
import { createSessionRefresher, SecretChangeSuppressor } from '../src/sessionRefresh';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function makeSandbox(overrides: Partial<SandboxResponse> = {}): SandboxResponse {
  return {
    id: 'sbx_1',
    name: 'gpu-1',
    project_id: 'proj_1',
    state: 'running',
    lifecycle_seq: 1,
    state_reason_code: null,
    state_reason: null,
    state_changed_ms: 1700000002000,
    created_ms: 1700000001000,
    terminated_ms: null,
    retry_count: 0,
    network: 'gateway',
    allowed_hosts: [],
    spec: {
      runtime: 'sandbox-vm',
      cpu: { vcpus: 4, memory_mb: 8192 },
      disk_mb: 51200,
      network: 'gateway',
      life: '24h',
    },
    ...overrides,
  };
}

function makeMinimalVscode(): typeof vscode {
  class FakeEmitter<T> {
    private readonly ls = new Set<(e: T) => unknown>();
    readonly event: vscode.Event<T> = (l) => (this.ls.add(l), { dispose: () => { this.ls.delete(l); } });
    fire(v: T) { this.ls.forEach((l) => l(v)); }
    dispose() { this.ls.clear(); }
  }
  const token: vscode.CancellationToken = {
    isCancellationRequested: false,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };
  return {
    Uri: { parse: (v: string) => ({ toString: () => v }) as unknown as vscode.Uri },
    EventEmitter: FakeEmitter,
    CancellationError: class extends Error { override name = 'CancellationError'; },
    ProgressLocation: { Notification: 15 },
    extensions: { getExtension: () => undefined },
    commands: { executeCommand: async () => undefined },
    window: {
      withProgress: async (_o: unknown, task: (p: { report: () => void }, t: vscode.CancellationToken) => unknown) =>
        task({ report: () => undefined }, token),
    },
    env: { clipboard: { writeText: async () => undefined }, openExternal: async () => true },
  } as unknown as typeof vscode;
}

const NOOP_TOKEN: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => undefined }),
};

describe('SessionRefresher', () => {
  it('keeps active Jupyter forwards alive across routine refreshes and transient error recovery, and invalidates on 401', async () => {
    const token = 'a'.repeat(64);
    let forwardClosed = 0;
    let mode: 'ok' | 'transient_500' | 'unauthorized' = 'ok';
    let storedProject: string | undefined = 'default';
    let pollingStopped = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (mode === 'transient_500') {
        return jsonResponse({ error: 'internal', message: 'temporary outage' }, 500);
      }
      if (mode === 'unauthorized') {
        return jsonResponse({ error: 'unauthorized', message: 'revoked key' }, 401);
      }
      if (method === 'GET' && url.endsWith('/v1/projects')) {
        return jsonResponse({
          items: [{ id: 'p1', slug: 'default', name: 'Default', created_at: 1, active_sandboxes: 1, api_keys: 1, spent_30d_micro: 0 }],
        });
      }
      if (method === 'GET' && url.includes('/compute/v1/sandboxes?limit=200')) {
        return jsonResponse({ items: [makeSandbox({ id: 'sbx_1', state: 'running' })], next_cursor: null });
      }
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_1')) {
        return jsonResponse(makeSandbox({ id: 'sbx_1', state: 'running' }));
      }
      if (method === 'GET' && url.endsWith('/v1/projects/default/offers')) {
        return jsonResponse({
          project: 'default',
          gpus: { models: ['h100'], classes: ['cuda'], offered: ['h100'], per_gpu_limits: [] },
          limits: { max_sandboxes: 5, max_accelerators: 2, max_vcpus: 16, max_memory_mb: 65536, max_life_seconds: 86400 },
        });
      }
      if (method === 'GET' && url.endsWith('/v1/me')) {
        return jsonResponse({ user: { id: 'u1', email: 'a@rsibox.ai', name: 'A' }, organization: { id: 'o1', name: 'Org', slug: 'org', role: 'owner' }, project_id: null, via: 'api_key' });
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_1/exec')) {
        return jsonResponse({ exec_id: 'ex_1', run_id: 'run_1' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_1/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_1', run_id: 'run_1', sandbox_id: 'sbx_1', state: 'done', exit_code: 0, oom_killed: false },
          stdout: { segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `RSIBOX_JUPYTER_READY {"token":"${token}","reused":true}\n` }], next_since: 1 },
          stderr: { segments: [], next_since: 0 },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_valid_key',
      getProject: () => storedProject,
      setProject: async (slug) => { storedProject = slug; },
      onClientReset: () => jupyterProvider.invalidateAll(),
      log: () => undefined,
      fetch: mockFetch,
      clientFactory: (opts) => {
        const sdk = new RsiboxClient({ ...opts, maxRetries: 0 });
        sdk.connectSandboxPort = async () =>
          ({
            host: '127.0.0.1',
            port: 49200,
            url: 'http://127.0.0.1:49200',
            check: () => undefined,
            close: async () => { forwardClosed += 1; },
          }) as Awaited<ReturnType<RsiboxClient['connectSandboxPort']>>;
        return sdk;
      },
    });

    const jupyterProvider = new RsiboxJupyterServerProvider({ client, vscode: makeMinimalVscode() });

    let state: ControlCenterState = {
      status: 'loading',
      currentProject: 'default',
      projects: [],
      offers: null,
      boxes: [],
      refreshing: false,
      creating: false,
      createProgress: '',
      connectingBoxId: null,
      startingJupyterBoxIds: [],
      lastUpdatedMs: null,
    };

    const { refreshAll } = createSessionRefresher({
      client,
      jupyterProvider,
      getStoredProject: () => storedProject,
      setStoredProject: async (slug) => { storedProject = slug; },
      getState: () => state,
      updateState: (patch) => { state = { ...state, ...patch }; },
      startPollingIfNeeded: () => undefined,
      stopPolling: () => { pollingStopped += 1; },
      log: () => undefined,
    });

    await refreshAll();
    await jupyterProvider.resolveJupyterServer({ id: 'sbx_1', label: 'gpu-1' }, NOOP_TOKEN);
    assert.ok(jupyterProvider.getCachedConnection('sbx_1'));

    // Non-silent manual refresh must keep healthy running Jupyter forwards alive
    await refreshAll();
    assert.equal(forwardClosed, 0);
    assert.ok(jupyterProvider.getCachedConnection('sbx_1'));

    // Transient 500 error followed by recovery refresh must NOT reset client or close forwards
    mode = 'transient_500';
    await refreshAll();
    assert.equal(state.status, 'error');
    assert.equal(forwardClosed, 0);

    mode = 'ok';
    await refreshAll();
    assert.equal(state.status, 'ready');
    assert.equal(forwardClosed, 0);
    assert.ok(jupyterProvider.getCachedConnection('sbx_1'));

    // HTTP 401 MUST invalidate cached Jupyter connections and stop polling
    mode = 'unauthorized';
    await refreshAll();
    assert.equal(state.status, 'not_authenticated');
    assert.equal(forwardClosed, 1);
    assert.equal(jupyterProvider.getCachedConnection('sbx_1'), undefined);
    assert.equal(pollingStopped, 1);
  });

  it('clears stale STATE_ACTIVE_PROJECT before querying listBoxes when switching accounts', async () => {
    let storedProject: string | undefined = 'team-a';
    const sandboxProjectHeaders: Array<string | null> = [];
    const seenOfferUrls: string[] = [];

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const headers = new Headers(init?.headers);

      if (url.endsWith('/v1/projects')) {
        // Account B only has 'team-b' (no 'team-a' and no 'default')
        return jsonResponse({
          items: [{ id: 'p_b', slug: 'team-b', name: 'Team B', created_at: 2, active_sandboxes: 1, api_keys: 1, spent_30d_micro: 0 }],
        });
      }
      if (url.includes('/compute/v1/sandboxes?limit=200')) {
        const proj = headers.get('X-Breadboard-Project');
        sandboxProjectHeaders.push(proj);
        if (proj === 'team-a') {
          return jsonResponse({ error: 'forbidden', message: 'unknown project team-a' }, 403);
        }
        return jsonResponse({ items: [makeSandbox({ id: 'sbx_b', project_id: 'p_b' })], next_cursor: null });
      }
      if (url.endsWith('/v1/projects/team-b/offers')) {
        seenOfferUrls.push(url);
        return jsonResponse({
          project: 'team-b',
          gpus: { models: ['b200'], classes: ['cuda'], offered: ['b200'], per_gpu_limits: [] },
          limits: { max_sandboxes: 5, max_accelerators: 2, max_vcpus: 16, max_memory_mb: 65536, max_life_seconds: 86400 },
        });
      }
      if (url.endsWith('/v1/me')) {
        return jsonResponse({ user: { id: 'u_b', email: 'b@rsibox.ai', name: 'B' }, organization: { id: 'o_b', name: 'Org B', slug: 'org-b', role: 'owner' }, project_id: null, via: 'api_key' });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_account_b_key',
      getProject: () => storedProject,
      setProject: async (slug) => { storedProject = slug; },
      log: () => undefined,
      fetch: mockFetch,
    });
    const jupyterProvider = new RsiboxJupyterServerProvider({ client, vscode: makeMinimalVscode() });

    let state: ControlCenterState = {
      status: 'loading',
      currentProject: 'team-a',
      projects: [],
      offers: null,
      boxes: [],
      refreshing: false,
      creating: false,
      createProgress: '',
      connectingBoxId: null,
      startingJupyterBoxIds: [],
      lastUpdatedMs: null,
    };

    const { refreshAll } = createSessionRefresher({
      client,
      jupyterProvider,
      getStoredProject: () => storedProject,
      setStoredProject: async (slug) => { storedProject = slug; },
      getState: () => state,
      updateState: (patch) => { state = { ...state, ...patch }; },
      startPollingIfNeeded: () => undefined,
      stopPolling: () => undefined,
      log: () => undefined,
    });

    await refreshAll();
    assert.equal(state.status, 'ready');
    assert.equal(storedProject, 'team-b');
    assert.equal(state.currentProject, 'team-b');
    assert.deepEqual(sandboxProjectHeaders, ['team-b']);
    assert.equal(seenOfferUrls.length, 1);
    assert.deepEqual(state.boxes.map((b) => b.id), ['sbx_b']);
    assert.equal(state.offers?.project, 'team-b');
  });
});

describe('SecretChangeSuppressor', () => {
  it('suppresses self-triggered events (sync or async), cleans up unfired deletes, and passes external events through', async () => {
    const sup = new SecretChangeSuppressor(30);

    // External event when idle passes through
    assert.equal(sup.consumeIfSelf(), false);

    // Synchronous onDidChange during store()
    let syncSuppressed = false;
    await sup.run(async () => {
      syncSuppressed = sup.consumeIfSelf();
    });
    assert.equal(syncSuppressed, true);
    assert.equal(sup.consumeIfSelf(), false);

    // Asynchronous onDidChange right after store() resolves
    await sup.run(async () => undefined);
    assert.equal(sup.consumeIfSelf(), true);
    assert.equal(sup.consumeIfSelf(), false);

    // Unfired delete() expires cleanly after fallback window so future external events pass through
    await sup.run(async () => undefined);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(sup.consumeIfSelf(), false);

    // Failed op immediately releases its token
    await assert.rejects(
      () => sup.run(() => Promise.reject(new Error('keychain locked'))),
      /keychain locked/,
    );
    assert.equal(sup.consumeIfSelf(), false);
  });
});
