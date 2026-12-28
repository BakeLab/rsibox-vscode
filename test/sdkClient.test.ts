import * as assert from 'node:assert/strict';
import { spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { RsiboxClient, type SandboxResponse } from '@rsibox/sdk';
import { CODE_REMOTE_SCRIPT, JUPYTER_REMOTE_SCRIPT } from '../src/guestScripts';
import type { DeviceAuthPrompt } from '../src/parsers';
import { RsiboxClientError, RsiboxSdkClient } from '../src/sdkClient';

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function bodyText(init: RequestInit | undefined): string {
  assert.equal(typeof init?.body, 'string', 'expected a JSON string request body');
  return init?.body as string;
}

function headerValues(headers: Headers | undefined): string[] {
  const vals: string[] = [];
  headers?.forEach((v) => vals.push(v));
  return vals;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function makeSandbox(overrides: Partial<SandboxResponse> = {}): SandboxResponse {
  return {
    id: 'sbx_test1',
    name: 'gpu-dev',
    project_id: 'proj_1',
    state: 'running',
    lifecycle_seq: 2,
    state_reason_code: null,
    state_reason: null,
    state_changed_ms: 1700000002000,
    created_ms: 1700000001000,
    terminated_ms: null,
    retry_count: 0,
    network: 'gateway',
    allowed_hosts: [],
    region: 'us-west-2',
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

function buildMultipartDownload(bytes: Uint8Array, boundary: string, badSha = false): Response {
  const digest = badSha
    ? '0'.repeat(64)
    : createHash('sha256').update(bytes).digest('hex');
  const receipt = JSON.stringify({ size: bytes.byteLength, sha256: digest });
  const enc = new TextEncoder();
  const parts = [
    enc.encode(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    bytes,
    enc.encode(`\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n${receipt}\r\n--${boundary}--\r\n`),
  ];
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const merged = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    merged.set(p, off);
    off += p.byteLength;
  }
  return new Response(merged, {
    status: 200,
    headers: { 'Content-Type': `multipart/mixed; boundary="${boundary}"` },
  });
}

describe('RsiboxSdkClient', () => {
  it('lists projects, switches active project header, fetches offers, creates/stops boxes, and verifies auth', async () => {
    const seenRequests: Array<{ method: string; url: string; headers: Headers; body?: string }> = [];
    let currentProject: string | undefined = undefined;
    let waitCalls = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      seenRequests.push({ method, url, headers, body });

      if (method === 'GET' && url.endsWith('/v1/me')) {
        return jsonResponse({
          user: { id: 'u1', email: 'dev@rsibox.ai', name: 'Dev' },
          organization: { id: 'o1', name: 'Lab', slug: 'lab', role: 'owner' },
          project_id: null,
          via: 'api_key',
        });
      }
      if (method === 'GET' && url.endsWith('/v1/projects')) {
        return jsonResponse({
          items: [
            { id: 'p1', slug: 'default', name: 'Default', created_at: 1, active_sandboxes: 1, api_keys: 1, spent_30d_micro: 0 },
            { id: 'p2', slug: 'ml-lab', name: 'ML Lab', created_at: 2, active_sandboxes: 0, api_keys: 0, spent_30d_micro: 0 },
          ],
        });
      }
      if (method === 'GET' && url.endsWith('/v1/projects/ml-lab/offers')) {
        return jsonResponse({
          project: 'ml-lab',
          gpus: { models: ['h100'], classes: ['cuda'], offered: ['h100'], per_gpu_limits: [] },
          limits: { max_sandboxes: 10, max_accelerators: 4, max_vcpus: 64, max_memory_mb: 262144, max_life_seconds: 86400 },
        });
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes')) {
        return jsonResponse(makeSandbox({ id: 'sbx_new', name: 'train', state: 'creating' }));
      }
      if (method === 'GET' && url.includes('/compute/v1/sandboxes/sbx_new/wait')) {
        waitCalls += 1;
        return jsonResponse(makeSandbox({ id: 'sbx_new', name: 'train', state: 'running' }));
      }
      if (method === 'GET' && url.includes('/compute/v1/sandboxes/sbx_new/events')) {
        return jsonResponse({
          items: [{ seq: 1, ts_ms: 1000, state: 'running', reason: null, reason_code: null }],
          truncated: false,
        });
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_new/stop')) {
        return jsonResponse({ sandbox_id: 'sbx_new', state: 'terminating' });
      }
      if (method === 'GET' && url.includes('/compute/v1/sandboxes?limit=200')) {
        return jsonResponse({ items: [makeSandbox({ id: 'sbx_new' })], next_cursor: null });
      }
      return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => currentProject,
      setProject: async (slug) => {
        currentProject = slug;
      },
      log: () => undefined,
      fetch: mockFetch,
    });

    const me = await client.verifyApiKey('rsibox_test_key');
    assert.equal(me.user?.email, 'dev@rsibox.ai');

    const projects = await client.listProjects();
    assert.equal(projects.length, 2);

    await client.useProject('ml-lab');
    assert.equal(currentProject, 'ml-lab');

    const offers = await client.getProjectOffers();
    assert.equal(offers.project, 'ml-lab');
    assert.deepEqual(offers.gpus.offered, ['h100']);

    const progressLines: string[] = [];
    const createdId = await client.createBox(
      { name: 'train', cores: 8, memoryGiB: 32, diskGiB: 100, accelerator: 'h100', life: '4h', network: 'gateway' },
      (line) => progressLines.push(line),
    );
    assert.equal(createdId, 'sbx_new');
    assert.equal(waitCalls, 1);
    assert.ok(progressLines.some((l) => l.includes('running')));

    // Verify project header was sent on compute requests after useProject()
    const createReq = seenRequests.find((r) => r.method === 'POST' && r.url.endsWith('/compute/v1/sandboxes'));
    assert.ok(
      headerValues(createReq?.headers).includes('ml-lab'),
      'expected active project slug header on compute request',
    );
    assert.equal(createReq?.headers.get('Authorization'), 'Bearer rsibox_test_key');

    const boxes = await client.listBoxes();
    assert.equal(boxes.length, 1);

    const events = await client.getBoxEvents('sbx_new');
    assert.equal(events.items.length, 1);

    const stopSummary = await client.stopBox('sbx_new');
    assert.match(stopSummary, /sbx_new/);
  });

  it('provisions a new Jupyter sandbox over SDK private port, runs guest bootstrap, and never logs tokens', async () => {
    const token = 'f'.repeat(64);
    const logs: string[] = [];
    const progress: string[] = [];
    let createBody: Record<string, unknown> | undefined;
    let execBody: Record<string, unknown> | undefined;
    let connectedArgs: [string, number] | undefined;
    let closedForward = false;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes')) {
        createBody = JSON.parse(bodyText(init)) as Record<string, unknown>;
        return jsonResponse(
          makeSandbox({
            id: 'sbx_jup',
            name: 'nb-h100',
            state: 'creating',
            spec: {
              runtime: 'sandbox-vm',
              cpu: { vcpus: 2, memory_mb: 4096 },
              disk_mb: 51200,
              network: 'gateway',
            },
          }),
        );
      }
      if (method === 'GET' && url.includes('/compute/v1/sandboxes/sbx_jup/wait')) {
        return jsonResponse(
          makeSandbox({
            id: 'sbx_jup',
            name: 'nb-h100',
            state: 'running',
            region: 'us-east-1',
            spec: {
              runtime: 'sandbox-vm',
              cpu: { vcpus: 2, memory_mb: 4096 },
              disk_mb: 51200,
              network: 'gateway',
            },
          }),
        );
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_jup/exec')) {
        execBody = JSON.parse(bodyText(init)) as Record<string, unknown>;
        return jsonResponse({ exec_id: 'ex_jup', run_id: 'run_1' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_jup/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_jup', run_id: 'run_1', sandbox_id: 'sbx_jup', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `\nRSIBOX_JUPYTER_READY {"token":"${token}","reused":false}\n` }],
            next_since: 1,
          },
          stderr: {
            segments: [
              { id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `Installing jupyter-server... ?token=${token}\n` },
            ],
            next_since: 1,
          },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: (line) => logs.push(line),
      fetch: mockFetch,
      clientFactory: (opts) => {
        const sdk = new RsiboxClient(opts);
        sdk.connectSandboxPort = async (sandboxId: string, port: number) => {
          connectedArgs = [sandboxId, port];
          return {
            host: '127.0.0.1',
            port: 49123,
            url: 'http://127.0.0.1:49123',
            check: () => undefined,
            close: async () => {
              closedForward = true;
            },
          } as Awaited<ReturnType<RsiboxClient['connectSandboxPort']>>;
        };
        return sdk;
      },
    });

    const info = await client.startJupyter(
      undefined,
      { name: 'nb-h100', accelerator: 'h100', workspace: '/root/workspace' },
      { onLine: (l) => progress.push(l) },
    );

    assert.equal((createBody?.spec as Record<string, unknown>).ingress, undefined);
    assert.deepEqual(connectedArgs, ['sbx_jup', 8888]);
    assert.equal(Array.isArray(execBody?.cmd), true);
    assert.equal((execBody?.cmd as string[])[2], JUPYTER_REMOTE_SCRIPT);
    assert.deepEqual((execBody?.cmd as string[]).slice(3), [
      'rsibox-jupyter',
      '8888',
      '/root/workspace',
      'auto',
      'server',
    ]);
    assert.equal(info.boxId, 'sbx_jup');
    assert.equal(info.url, 'http://127.0.0.1:49123');
    assert.equal(info.wsUrl, 'ws://127.0.0.1:49123');
    assert.equal(info.token, token);
    assert.equal(info.port, 8888);
    assert.equal(info.region, 'us-east-1');
    assert.equal(info.workspace, '/root/workspace');
    assert.equal(info.created, true);
    assert.ok(info.isHealthy);
    assert.equal(info.isHealthy(), true);
    await info.close?.();
    assert.equal(closedForward, true);
    assert.equal(info.isHealthy(), false);
    assert.ok(logs.every((l) => !l.includes(token)));
    assert.ok(progress.every((l) => !l.includes(token)));
  });

  it('attaches Jupyter to an existing network=none Box without public ingress', async () => {
    const token = 'e'.repeat(64);
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_private')) {
        return jsonResponse(
          makeSandbox({
            id: 'sbx_private',
            state: 'running',
            network: 'none',
            tunnels: [],
            spec: {
              runtime: 'sandbox-vm',
              cpu: { vcpus: 2, memory_mb: 4096 },
              disk_mb: 51200,
              network: 'none',
            },
          }),
        );
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_private/exec')) {
        return jsonResponse({ exec_id: 'ex_priv', run_id: 'run_2' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_priv/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_priv', run_id: 'run_2', sandbox_id: 'sbx_private', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `RSIBOX_JUPYTER_READY {"token":"${token}","reused":true}\n` }],
            next_since: 1,
          },
          stderr: { segments: [], next_since: 0 },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => undefined,
      setProject: async () => undefined,
      log: () => undefined,
      fetch: mockFetch,
      clientFactory: (opts) => {
        const sdk = new RsiboxClient(opts);
        sdk.connectSandboxPort = async () =>
          ({
            host: '127.0.0.1',
            port: 49124,
            url: 'http://127.0.0.1:49124',
            check: () => undefined,
            close: async () => undefined,
          }) as Awaited<ReturnType<RsiboxClient['connectSandboxPort']>>;
        return sdk;
      },
    });

    const info = await client.startJupyter('sbx_private', { noInstall: true });
    assert.equal(info.boxId, 'sbx_private');
    assert.equal(info.url, 'http://127.0.0.1:49124');
    assert.equal(info.created, false);
  });

  it('opens VS Code Remote Tunnel: streams GitHub device auth and returns immediately on RSIBOX_CODE_READY', async () => {
    const authPrompts: DeviceAuthPrompt[] = [];
    const lines: string[] = [];
    let execCount = 0;
    let servePollCount = 0;

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_code')) {
        return jsonResponse(makeSandbox({ id: 'sbx_code', state: 'running', network: 'gateway', allowed_hosts: [] }));
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_code/exec')) {
        execCount += 1;
        const body = JSON.parse(bodyText(init)) as { cmd: string[] };
        assert.equal(body.cmd[3], CODE_REMOTE_SCRIPT);
        return jsonResponse({ exec_id: execCount === 1 ? 'ex_prep' : 'ex_serve', run_id: `run_${execCount}` });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_prep/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_prep', run_id: 'run_1', sandbox_id: 'sbx_code', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: '{"license_accepted":true,"tunnel":null}\n' }],
            next_since: 1,
          },
          stderr: { segments: [], next_since: 0 },
          output_complete: true,
        });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_serve/output')) {
        servePollCount += 1;
        if (servePollCount === 1) {
          return jsonResponse({
            exec: { exec_id: 'ex_serve', run_id: 'run_2', sandbox_id: 'sbx_code', state: 'pending', exit_code: null, oom_killed: null },
            stdout: {
              segments: [
                {
                  id: 1,
                  ts_ms: 1,
                  timestamp: '2026-01-01T00:00:00Z',
                  data: '[2026-01-01 00:00:00] info To grant access to the server, please log into https://github.com/login/device and use code ABCD-1234\n',
                },
              ],
              next_since: 1,
            },
            stderr: { segments: [], next_since: 0 },
            output_complete: false,
          });
        }
        return jsonResponse({
          exec: { exec_id: 'ex_serve', run_id: 'run_2', sandbox_id: 'sbx_code', state: 'pending', exit_code: null, oom_killed: null },
          stdout: {
            segments: [
              {
                id: 2,
                ts_ms: 2,
                timestamp: '2026-01-01T00:00:01Z',
                data: '\nRSIBOX_CODE_READY {"name":"rsi-0123456789abcdef","tunnel":"Connected","has_editor_link":true}\n',
              },
            ],
            next_since: 2,
          },
          stderr: { segments: [], next_since: 0 },
          output_complete: false,
        });
      }
      return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: () => undefined,
      fetch: mockFetch,
    });

    const link = await client.openCodeTunnel('sbx_code', {
      onLine: (l) => lines.push(l),
      onDeviceAuth: (p) => authPrompts.push(p),
    });

    assert.equal(execCount, 2);
    assert.deepEqual(authPrompts, [
      { verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' },
    ]);
    assert.deepEqual(link, {
      url: 'https://vscode.dev/tunnel/rsi-0123456789abcdef/root/workspace',
      tunnelName: 'rsi-0123456789abcdef',
      remoteFolder: '/root/workspace',
    });
  });

  it('reuses an already-connected VS Code Remote Tunnel during prepare without starting serve', async () => {
    let execCount = 0;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_ready')) {
        return jsonResponse(makeSandbox({ id: 'sbx_ready', state: 'running' }));
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_ready/exec')) {
        execCount += 1;
        return jsonResponse({ exec_id: 'ex_prep', run_id: 'run_1' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_prep/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_prep', run_id: 'run_1', sandbox_id: 'sbx_ready', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [
              {
                id: 1,
                ts_ms: 1,
                timestamp: '2026-01-01T00:00:00Z',
                data: '{"license_accepted":true,"tunnel":{"name":"rsi-existingtunnel01","tunnel":"Connected","has_editor_link":true}}\n',
              },
            ],
            next_since: 1,
          },
          stderr: { segments: [], next_since: 0 },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: () => undefined,
      fetch: mockFetch,
    });

    const link = await client.openCodeTunnel('sbx_ready');
    assert.equal(execCount, 1);
    assert.equal(link.tunnelName, 'rsi-existingtunnel01');
  });

  it('uploads and downloads files via Direct-First transfer and cleans up temp files on checksum failure', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsibox-vscode-test-'));
    try {
      const localUpload = path.join(tmpDir, 'hello.txt');
      const localDownload = path.join(tmpDir, 'downloaded.txt');
      const localBadDownload = path.join(tmpDir, 'corrupt.txt');
      const payload = new TextEncoder().encode('hello direct-first rsibox!'.repeat(3000));
      const digest = createHash('sha256').update(payload).digest('hex');
      await fs.writeFile(localUpload, payload);

      let directUploadSawApiKey = false;
      let directUploadSawProject = false;

      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = requestUrl(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);

        if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_fs/files/direct-transfer')) {
          const req = JSON.parse(bodyText(init)) as { op: string; path: string };
          if (req.op === 'put') {
            return jsonResponse({
              available: true,
              url: 'https://node-1.rsibox.ai/direct/put/1',
              method: 'PUT',
              token: 'direct_put_tok',
            });
          }
          return jsonResponse({
            available: true,
            url: `https://node-1.rsibox.ai/direct/get/${req.path.includes('corrupt') ? 'bad' : 'ok'}`,
            method: 'GET',
            token: 'direct_get_tok',
          });
        }
        if (method === 'PUT' && url === 'https://node-1.rsibox.ai/direct/put/1') {
          directUploadSawApiKey = headers.get('Authorization') === 'Bearer rsibox_test_key';
          directUploadSawProject = headerValues(headers).includes('default');
          assert.equal(headers.get('Authorization'), 'Bearer direct_put_tok');
          assert.equal(headers.get('X-BB-File-SHA256'), digest);
          return jsonResponse({ size: payload.byteLength, sha256: digest });
        }
        if (method === 'GET' && url === 'https://node-1.rsibox.ai/direct/get/ok') {
          assert.equal(headers.get('Authorization'), 'Bearer direct_get_tok');
          return buildMultipartDownload(payload, 'rsibox_boundary_ok', false);
        }
        if (method === 'GET' && url === 'https://node-1.rsibox.ai/direct/get/bad') {
          return buildMultipartDownload(payload, 'rsibox_boundary_bad', true);
        }
        return jsonResponse({ error: 'not_found', message: `unexpected ${method} ${url}` }, 404);
      };

      const client = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.ai',
        getApiKey: async () => 'rsibox_test_key',
        getProject: () => 'default',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
      });

      const uploadMsg = await client.uploadFile('sbx_fs', localUpload, '/root/workspace/hello.txt');
      assert.match(uploadMsg, /Uploaded/);
      assert.equal(directUploadSawApiKey, false);
      assert.equal(directUploadSawProject, false);

      const downloadMsg = await client.downloadFile('sbx_fs', '/root/workspace/hello.txt', localDownload);
      assert.match(downloadMsg, /Downloaded/);
      assert.deepEqual(await fs.readFile(localDownload), Buffer.from(payload));

      await assert.rejects(
        () => client.downloadFile('sbx_fs', '/root/workspace/corrupt.txt', localBadDownload),
        /SHA-256/,
      );
      const remaining = await fs.readdir(tmpDir);
      assert.equal(remaining.some((f) => f.includes('corrupt.txt')), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies HTTP 401 as NOT_AUTHENTICATED and resets cached client for re-authentication', async () => {
    let apiKey = 'bad_key';
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      if (headers.get('Authorization') === 'Bearer bad_key') {
        return jsonResponse({ error: 'unauthorized', message: 'invalid API key' }, 401);
      }
      return jsonResponse({ items: [] });
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => apiKey,
      getProject: () => undefined,
      setProject: async () => undefined,
      log: () => undefined,
      fetch: mockFetch,
    });

    await assert.rejects(
      () => client.listProjects(),
      (err: unknown) => {
        assert.ok(err instanceof RsiboxClientError);
        assert.equal(err.kind, 'NOT_AUTHENTICATED');
        assert.equal(err.status, 401);
        return true;
      },
    );

    // Next call picks up updated API key automatically because cached client was reset on 401
    apiKey = 'good_key';
    const projects = await client.listProjects();
    assert.deepEqual(projects, []);
  });

  it('cancels requests when credentials change while the key is being read', async () => {
    const seenAuth: Array<string | null> = [];
    let releaseOldKey: (key: string) => void = () => undefined;
    let keyReads = 0;
    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: () => {
        keyReads += 1;
        // First read is slow (SecretStorage) and returns the signed-out key.
        return keyReads === 1
          ? new Promise<string>((resolve) => { releaseOldKey = resolve; })
          : Promise.resolve('new_key');
      },
      getProject: () => undefined,
      setProject: async () => undefined,
      log: () => undefined,
      fetch: async (_input, init) => {
        seenAuth.push(new Headers(init?.headers).get('Authorization'));
        return jsonResponse({ items: [] });
      },
    });

    const inFlight = client.listProjects();
    await new Promise((r) => setImmediate(r));
    client.resetClient(); // sign-out / key change happens mid-read
    releaseOldKey('old_key');
    await assert.rejects(inFlight, (error: unknown) => error instanceof RsiboxClientError && error.kind === 'CANCELLED');
    await client.listProjects();

    assert.deepEqual(seenAuth, ['Bearer new_key']);
  });

  it('propagates cancellation cleanly via AbortSignal', async () => {
    const ac = new AbortController();
    ac.abort();

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => undefined,
      setProject: async () => undefined,
      log: () => undefined,
      fetch: async (_url, init) => {
        if (init?.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        return jsonResponse({ items: [] });
      },
    });

    await assert.rejects(
      () => client.listBoxes(ac.signal),
      (err: unknown) => {
        assert.ok(err instanceof RsiboxClientError);
        assert.equal(err.kind, 'CANCELLED');
        return true;
      },
    );
  });

  it('coalesces parallel cold-start getClient() calls into one RsiboxClient', async () => {
    let keyReads = 0;
    let factoryCalls = 0;
    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => {
        keyReads += 1;
        await new Promise((r) => setTimeout(r, 15));
        return 'rsibox_cold_key';
      },
      getProject: () => 'default',
      setProject: async () => undefined,
      log: () => undefined,
      fetch: async () => jsonResponse({ items: [], next_cursor: null }),
      clientFactory: (opts) => {
        factoryCalls += 1;
        return new RsiboxClient(opts);
      },
    });

    await Promise.all([client.listProjects(), client.listBoxes()]);
    assert.equal(keyReads, 1);
    assert.equal(factoryCalls, 1);
  });

  it('invokes onClientReset on resetClient/401, but does not reset active session when verifyApiKey fails with 401', async () => {
    let resetCalls = 0;
    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_good_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      onClientReset: () => {
        resetCalls += 1;
      },
      log: () => undefined,
      fetch: async (input, init) => {
        const auth = new Headers(init?.headers).get('Authorization');
        if (requestUrl(input).endsWith('/v1/me') && auth === 'Bearer bad_candidate') {
          return jsonResponse({ error: 'unauthorized', message: 'bad candidate key' }, 401);
        }
        return jsonResponse({ items: [] });
      },
    });

    await client.listProjects();
    assert.equal(resetCalls, 0);

    await assert.rejects(
      () => client.verifyApiKey('bad_candidate'),
      (err: unknown) => err instanceof RsiboxClientError && err.kind === 'NOT_AUTHENTICATED',
    );
    assert.equal(resetCalls, 0);

    client.resetClient();
    assert.equal(resetCalls, 1);
  });

  it('paginates listBoxes across next_cursor with deduplication and a bounded page cap', async () => {
    const cursorsSeen: Array<string | null> = [];
    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: () => undefined,
      fetch: async (input) => {
        const u = new URL(requestUrl(input));
        const cursor = u.searchParams.get('cursor');
        cursorsSeen.push(cursor);
        const page = cursor ? Number(cursor.replace('p', '')) : 1;
        return jsonResponse({
          items: [
            makeSandbox({ id: `sbx_${page}`, created_ms: 1000 + page }),
            makeSandbox({ id: 'sbx_dup', created_ms: 500 }),
          ],
          next_cursor: `p${page + 1}`,
        });
      },
    });

    const boxes = await client.listBoxes();
    assert.equal(cursorsSeen.length, 10);
    assert.equal(cursorsSeen[0], null);
    assert.equal(cursorsSeen[1], 'p2');
    assert.equal(boxes.length, 11); // 10 unique page IDs + 1 deduplicated sbx_dup
  });

  it('fails instead of succeeding when exec exits with null exitCode, oomKilled, or non-done state', async () => {
    const cases: Array<{
      label: string;
      exec: { state: string; exit_code: number | null; oom_killed: boolean | null };
      match: RegExp;
    }> = [
      { label: 'oom', exec: { state: 'done', exit_code: null, oom_killed: true }, match: /out-of-memory|OOM/i },
      { label: 'failed', exec: { state: 'failed', exit_code: null, oom_killed: false }, match: /state: failed/i },
      { label: 'cancelled', exec: { state: 'cancelled', exit_code: null, oom_killed: false }, match: /state: cancelled/i },
      { label: 'null-code', exec: { state: 'done', exit_code: null, oom_killed: false }, match: /unknown exit code/i },
    ];

    for (const tc of cases) {
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = requestUrl(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_1')) {
          return jsonResponse(makeSandbox({ id: 'sbx_1', state: 'running' }));
        }
        if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_1/exec')) {
          return jsonResponse({ exec_id: 'ex_1', run_id: 'run_1' });
        }
        if (method === 'GET' && url.includes('/compute/v1/execs/ex_1/output')) {
          return jsonResponse({
            exec: { exec_id: 'ex_1', run_id: 'run_1', sandbox_id: 'sbx_1', ...tc.exec },
            stdout: { segments: [], next_since: 0 },
            stderr: { segments: [], next_since: 0 },
            output_complete: true,
          });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      };

      const client = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.ai',
        getApiKey: async () => 'rsibox_test_key',
        getProject: () => 'default',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
      });

      await assert.rejects(() => client.execCommand('sbx_1', 'echo hi'), tc.match, `execCommand (${tc.label})`);
      await assert.rejects(() => client.installPackageSet('sbx_1', 'docker'), tc.match, `installPackageSet (${tc.label})`);
      await assert.rejects(() => client.startJupyter('sbx_1'), tc.match, `startJupyter (${tc.label})`);
      await assert.rejects(() => client.openCodeTunnel('sbx_1'), tc.match, `openCodeTunnel (${tc.label})`);
    }
  });

  it('reports Jupyter isHealthy false when forward.check() throws', async () => {
    const token = 'c'.repeat(64);
    let broken = false;
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_h')) {
        return jsonResponse(makeSandbox({ id: 'sbx_h', state: 'running' }));
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_h/exec')) {
        return jsonResponse({ exec_id: 'ex_h', run_id: 'run_1' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_h/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_h', run_id: 'run_1', sandbox_id: 'sbx_h', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `RSIBOX_JUPYTER_READY {"token":"${token}","reused":true}\n` }],
            next_since: 1,
          },
          stderr: { segments: [], next_since: 0 },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: () => undefined,
      fetch: mockFetch,
      clientFactory: (opts) => {
        const sdk = new RsiboxClient(opts);
        sdk.connectSandboxPort = async () =>
          ({
            host: '127.0.0.1',
            port: 49125,
            url: 'http://127.0.0.1:49125',
            check: () => {
              if (broken) throw new Error('lease renewal failed');
            },
            close: async () => undefined,
          }) as Awaited<ReturnType<RsiboxClient['connectSandboxPort']>>;
        return sdk;
      },
    });

    const info = await client.startJupyter('sbx_h');
    assert.ok(info.isHealthy);
    assert.equal(info.isHealthy(), true);
    broken = true;
    assert.equal(info.isHealthy(), false);
  });

  it('rejects uploading non-regular files such as directories', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsibox-upload-dir-'));
    try {
      const client = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.ai',
        getApiKey: async () => 'rsibox_test_key',
        getProject: () => 'default',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: async () => jsonResponse({}),
      });
      await assert.rejects(
        () => client.uploadFile('sbx_1', tmpDir, '/root/workspace/dir'),
        /not a regular file/,
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts secrets logged to Output channel by execCommand and installPackageSet', async () => {
    const logs: string[] = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = requestUrl(input);
      const method = init?.method ?? 'GET';
      if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_log')) {
        return jsonResponse(makeSandbox({ id: 'sbx_log', state: 'running' }));
      }
      if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_log/exec')) {
        return jsonResponse({ exec_id: 'ex_log', run_id: 'run_1' });
      }
      if (method === 'GET' && url.includes('/compute/v1/execs/ex_log/output')) {
        return jsonResponse({
          exec: { exec_id: 'ex_log', run_id: 'run_1', sandbox_id: 'sbx_log', state: 'done', exit_code: 0, oom_killed: false },
          stdout: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: 'JUPYTER_TOKEN=top_secret_1 rsibox_live_secret2\n' }],
            next_since: 1,
          },
          stderr: {
            segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: 'Proxy-Authorization: Bearer proxy_tok_3\n' }],
            next_since: 1,
          },
          output_complete: true,
        });
      }
      return jsonResponse({ error: 'not_found' }, 404);
    };

    const client = new RsiboxSdkClient({
      getApiUrl: () => 'https://rsibox.ai',
      getApiKey: async () => 'rsibox_test_key',
      getProject: () => 'default',
      setProject: async () => undefined,
      log: (line) => logs.push(line),
      fetch: mockFetch,
    });

    await client.execCommand('sbx_log', 'echo token=cmd_secret_0');
    await client.installPackageSet('sbx_log', 'docker');
    const joined = logs.join('\n');
    for (const secret of ['cmd_secret_0', 'top_secret_1', 'rsibox_live_secret2', 'proxy_tok_3']) {
      assert.equal(joined.includes(secret), false, `expected "${secret}" to be redacted from logs`);
    }
  });

  it('uses resolved workspace and RSIBOX_PROJECT slug in openCodeTunnel', async () => {
    const prevEnvProject = process.env.RSIBOX_PROJECT;
    process.env.RSIBOX_PROJECT = 'env-project';
    let serveTunnelArg = '';
    let execCount = 0;

    try {
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = requestUrl(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_ws')) {
          return jsonResponse(makeSandbox({ id: 'sbx_ws', state: 'running' }));
        }
        if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_ws/exec')) {
          execCount += 1;
          const body = JSON.parse(bodyText(init)) as { cmd: string[] };
          if (execCount === 2) {
            serveTunnelArg = body.cmd[5] ?? '';
          }
          return jsonResponse({ exec_id: `ex_${execCount}`, run_id: `run_${execCount}` });
        }
        if (method === 'GET' && url.includes('/compute/v1/execs/ex_1/output')) {
          return jsonResponse({
            exec: { exec_id: 'ex_1', run_id: 'run_1', sandbox_id: 'sbx_ws', state: 'done', exit_code: 0, oom_killed: false },
            stdout: {
              segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: '{"license_accepted":true,"tunnel":null}\n' }],
              next_since: 1,
            },
            stderr: { segments: [], next_since: 0 },
            output_complete: true,
          });
        }
        if (method === 'GET' && url.includes('/compute/v1/execs/ex_2/output')) {
          return jsonResponse({
            exec: { exec_id: 'ex_2', run_id: 'run_2', sandbox_id: 'sbx_ws', state: 'pending', exit_code: null, oom_killed: null },
            stdout: {
              segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `RSIBOX_CODE_READY {"name":"${serveTunnelArg}","tunnel":"Connected"}\n` }],
              next_since: 1,
            },
            stderr: { segments: [], next_since: 0 },
            output_complete: false,
          });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      };

      const client = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.ai',
        getApiKey: async () => 'rsibox_test_key',
        getProject: () => undefined,
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
      });

      const link = await client.openCodeTunnel('sbx_ws', { workspace: '/srv/my repo' });
      assert.equal(
        link.url,
        `https://vscode.dev/tunnel/${serveTunnelArg}/srv/my%20repo`,
      );
      assert.equal(link.remoteFolder, '/srv/my repo');
      // Verify tunnel name derived from env-project, not undefined
      const { computeCodeTunnelName } = await import('../src/parsers');
      assert.equal(serveTunnelArg, computeCodeTunnelName('https://rsibox.ai', 'env-project', 'sbx_ws'));
    } finally {
      if (prevEnvProject === undefined) {
        delete process.env.RSIBOX_PROJECT;
      } else {
        process.env.RSIBOX_PROJECT = prevEnvProject;
      }
    }
  });

  it('uses P2P CLI port-forward when gateway advertises p2p_sessions and falls back if CLI is unavailable', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rsibox-vscode-p2p-'));
    try {
      const fakeCli = path.join(tmpDir, 'rsibox');
      const envDump = path.join(tmpDir, 'env.txt');
      await fs.writeFile(
        fakeCli,
        `#!/bin/sh\nprintf '%s|%s|%s|%s' "$*" "$RSIBOX_API_URL" "$RSIBOX_API_KEY" "$RSIBOX_PROJECT" > "${envDump}"\nprintf '{"box_id":"sbx_p2p","local_host":"127.0.0.1","local_port":52345,"remote_port":8888,"url":"http://127.0.0.1:52345","transport":"p2p"}\\n'\ntrap 'exit 0' TERM INT\nsleep 30\n`,
        { mode: 0o755 },
      );

      const token = 'a'.repeat(64);
      const mockFetch: typeof globalThis.fetch = async (input, init) => {
        const url = requestUrl(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && url.endsWith('/compute/healthz')) {
          return jsonResponse({ ok: true, sandbox_features: ['exposed_ports', 'p2p_sessions'] });
        }
        if (method === 'GET' && url.endsWith('/compute/v1/sandboxes/sbx_p2p')) {
          return jsonResponse(makeSandbox({ id: 'sbx_p2p', state: 'running' }));
        }
        if (method === 'POST' && url.endsWith('/compute/v1/sandboxes/sbx_p2p/exec')) {
          return jsonResponse({ exec_id: 'ex_j', run_id: 'run_j' });
        }
        if (method === 'GET' && url.includes('/compute/v1/execs/ex_j/output')) {
          return jsonResponse({
            exec: { exec_id: 'ex_j', run_id: 'run_j', sandbox_id: 'sbx_p2p', state: 'done', exit_code: 0, oom_killed: false },
            stdout: {
              segments: [{ id: 1, ts_ms: 1, timestamp: '2026-01-01T00:00:00Z', data: `RSIBOX_JUPYTER_READY {"token":"${token}","reused":true}\n` }],
              next_since: 1,
            },
            stderr: { segments: [], next_since: 0 },
            output_complete: true,
          });
        }
        return jsonResponse({ error: 'not_found' }, 404);
      };

      const client = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.example',
        getApiKey: async () => 'rsi_vscode_secret',
        getProject: () => 'ml-vscode',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
        cliBinary: fakeCli,
      });

      const info = await client.startJupyter('sbx_p2p', { port: 8888 });
      assert.ok(info.isHealthy);
      assert.ok(info.close);
      try {
        assert.equal(info.url, 'http://127.0.0.1:52345');
        assert.equal(info.wsUrl, 'ws://127.0.0.1:52345');
        assert.equal(info.isHealthy(), true);
        const dumped = await fs.readFile(envDump, 'utf8');
        const [argvPart = '', urlPart, keyPart, projPart] = dumped.split('|');
        assert.ok(argvPart.includes('box port-forward sbx_p2p 0:8888 --expose --transport auto --json'));
        assert.ok(!argvPart.includes('rsi_vscode_secret'));
        assert.equal(urlPart, 'https://rsibox.example');
        assert.equal(keyPart, 'rsi_vscode_secret');
        assert.equal(projPart, 'ml-vscode');
      } finally {
        await info.close();
      }
      assert.equal(info.isHealthy(), false);

      // Missing CLI falls back to SDK connectSandboxPort.
      let privateCalled = false;
      const fallbackClient = new RsiboxSdkClient({
        getApiUrl: () => 'https://rsibox.example',
        getApiKey: async () => 'rsi_vscode_secret',
        getProject: () => 'ml-vscode',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
        cliBinary: path.join(tmpDir, 'nonexistent-rsibox'),
        clientFactory: (opts) => {
          const inner = new RsiboxClient(opts);
          inner.connectSandboxPort = async () => {
            privateCalled = true;
            return {
              url: 'http://127.0.0.1:49999',
              check: () => undefined,
              close: async () => undefined,
            } as unknown as Awaited<ReturnType<RsiboxClient['connectSandboxPort']>>;
          };
          return inner;
        },
      });
      const fb = await fallbackClient.startJupyter('sbx_p2p', { port: 8888 });
      assert.equal(privateCalled, true);
      assert.equal(fb.url, 'http://127.0.0.1:49999');
      await fb.close?.();

      // Bundled helper inside extensionPath/bin/rsibox is preferred automatically.
      const extDir = path.join(tmpDir, 'ext');
      const bundledDir = path.join(extDir, 'bin');
      await fs.mkdir(bundledDir, { recursive: true });
      const bundledName = process.platform === 'win32' ? 'rsibox.exe' : 'rsibox';
      const bundledPath = path.join(bundledDir, bundledName);
      await fs.copyFile(fakeCli, bundledPath);
      await fs.chmod(bundledPath, 0o755);
      let spawnedCommand = '';
      const bundledClient = new RsiboxSdkClient({
        extensionPath: extDir,
        getApiUrl: () => 'https://rsibox.example',
        getApiKey: async () => 'rsi_vscode_secret',
        getProject: () => 'ml-vscode',
        setProject: async () => undefined,
        log: () => undefined,
        fetch: mockFetch,
        spawnProcess: ((...spawnArgs: Parameters<typeof spawnChild>) => {
          spawnedCommand = spawnArgs[0];
          return spawnChild(...spawnArgs);
        }) as typeof spawnChild,
      });
      const bundledInfo = await bundledClient.startJupyter('sbx_p2p', { port: 8888 });
      try {
        assert.equal(spawnedCommand, bundledPath);
        assert.equal(bundledInfo.url, 'http://127.0.0.1:52345');
      } finally {
        await bundledInfo.close?.();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
