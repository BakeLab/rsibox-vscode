import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCodeArgs,
  buildCreateBoxArgs,
  buildDownloadArgs,
  buildExecArgs,
  buildJupyterArgs,
  buildPackageSetArgs,
  buildRemoteTunnelUriString,
  buildUploadArgs,
  classifyCliError,
  formatAccelerator,
  formatDurationMs,
  formatMemoryMb,
  formatTtl,
  hasBoxTunnelPort,
  isBoxCodeCompatible,
  parseBoxEvents,
  parseBoxList,
  parseCodeEditorUrl,
  parseDeviceAuthPrompt,
  parseJupyterConnectionInfo,
  parseLifeToMs,
  parseProjectList,
  parseProjectOffers,
} from '../src/parsers';

describe('parseProjectList', () => {
  it('parses rsibox project list --json output', () => {
    const raw = JSON.stringify({
      items: [
        { id: 'proj_1', slug: 'default', name: 'Default Project', created_at: 1700000000 },
        { id: 'proj_2', slug: 'gpu-lab', name: '', created_at: 1700001000 },
      ],
    });
    const projects = parseProjectList(raw);
    assert.equal(projects.length, 2);
    assert.deepEqual(projects[0], {
      id: 'proj_1',
      slug: 'default',
      name: 'Default Project',
      createdAt: 1700000000,
    });
    assert.equal(projects[1].name, 'gpu-lab');
  });
});

describe('parseProjectOffers', () => {
  it('parses rsibox project offers --json output', () => {
    const raw = JSON.stringify({
      project: 'gpu-lab',
      gpus: {
        models: ['h100', 'b200'],
        classes: ['cuda'],
        offered: ['h100', 'b200'],
        per_gpu_limits: [{ vcpus: 16, memory_mb: 65536, disk_mb: 204800 }],
      },
      limits: {
        max_sandboxes: 10,
        max_accelerators: 4,
        max_vcpus: 64,
        max_memory_mb: 262144,
        max_life_seconds: 86400,
      },
    });
    const offers = parseProjectOffers(raw);
    assert.equal(offers.project, 'gpu-lab');
    assert.deepEqual(offers.gpus.offered, ['h100', 'b200']);
    assert.equal(offers.gpus.perGpuLimits[0].vcpus, 16);
    assert.equal(offers.limits.maxSandboxes, 10);
    assert.equal(offers.limits.maxAccelerators, 4);
    assert.equal(offers.limits.maxLifeSeconds, 86400);
  });

  it('handles nullable limits cleanly', () => {
    const raw = JSON.stringify({
      project: 'default',
      gpus: { models: [], classes: [], offered: [], per_gpu_limits: [] },
      limits: {
        max_sandboxes: 5,
        max_accelerators: null,
        max_vcpus: null,
        max_memory_mb: null,
        max_life_seconds: null,
      },
    });
    const offers = parseProjectOffers(raw);
    assert.equal(offers.limits.maxAccelerators, null);
    assert.equal(offers.limits.maxLifeSeconds, null);
  });
});

describe('parseBoxList', () => {
  it('parses and sorts active boxes ahead of terminated boxes', () => {
    const raw = JSON.stringify({
      items: [
        {
          id: 'sbx_old',
          name: 'old-box',
          state: 'terminated',
          project_id: 'proj_1',
          network: 'gateway',
          created_ms: 1700000005000,
          state_changed_ms: 1700000010000,
          terminated_ms: 1700000010000,
          spec: {
            runtime: 'sandbox-vm',
            network: 'gateway',
            disk_mb: 51200,
            cpu: { vcpus: 2, memory_mb: 4096 },
            accelerator: null,
          },
        },
        {
          id: 'sbx_gpu',
          name: 'train-h100',
          state: 'running',
          project_id: 'proj_1',
          network: 'gateway',
          created_ms: 1700000001000,
          state_changed_ms: 1700000002000,
          terminated_ms: null,
          spec: {
            runtime: 'sandbox-vm',
            network: 'gateway',
            disk_mb: 102400,
            life: '4h',
            expires_ms: 1700014402000,
            cpu: { vcpus: 8, memory_mb: 32768 },
            accelerator: { model: 'h100', count: 2 },
          },
        },
        {
          id: 'sbx_creating',
          name: 'starting',
          state: 'creating',
          project_id: 'proj_1',
          network: 'none',
          created_ms: 1700000003000,
          state_changed_ms: 1700000003000,
          terminated_ms: null,
          spec: {
            runtime: 'sandbox-vm',
            network: 'none',
            disk_mb: 8192,
            cpu: { vcpus: 4, memory_mb: 8192 },
            accelerator: null,
          },
        },
      ],
      next_cursor: null,
    });

    const boxes = parseBoxList(raw);
    assert.deepEqual(
      boxes.map((b) => b.id),
      ['sbx_gpu', 'sbx_creating', 'sbx_old'],
    );
    assert.equal(formatAccelerator(boxes[0].accelerator), 'H100 ×2');
    assert.equal(formatMemoryMb(boxes[0].memoryMb), '32 GiB');
    assert.equal(isBoxCodeCompatible(boxes[0]).ok, true);
    assert.equal(isBoxCodeCompatible(boxes[1]).ok, false);
    assert.equal(isBoxCodeCompatible(boxes[2]).ok, false);
  });
});

describe('parseBoxEvents', () => {
  it('parses rsibox box events --json output', () => {
    const raw = JSON.stringify({
      items: [
        { seq: 1, state: 'requested', ts_ms: 1000, node_id: null, reason: null, reason_code: null },
        { seq: 2, state: 'running', ts_ms: 3500, node_id: 'node-1', reason: 'ready', reason_code: null },
      ],
      truncated: false,
    });
    const res = parseBoxEvents(raw);
    assert.equal(res.truncated, false);
    assert.equal(res.items.length, 2);
    assert.equal(res.items[1].nodeId, 'node-1');
  });
});

describe('parseCodeEditorUrl', () => {
  it('extracts tunnel name and workspace folder from rsibox code stdout', () => {
    const link = parseCodeEditorUrl('https://vscode.dev/tunnel/rsi-a1b2c3d4e5f67890/root/workspace\n');
    assert.deepEqual(link, {
      url: 'https://vscode.dev/tunnel/rsi-a1b2c3d4e5f67890/root/workspace',
      tunnelName: 'rsi-a1b2c3d4e5f67890',
      remoteFolder: '/root/workspace',
    });
    assert.equal(
      buildRemoteTunnelUriString(link.tunnelName, '/root/workspace'),
      'vscode-remote://tunnel+rsi-a1b2c3d4e5f67890/root/workspace',
    );
  });

  it('returns null when no tunnel URL is present', () => {
    assert.equal(parseCodeEditorUrl('Preparing VS Code...\n'), null);
  });
});

describe('parseDeviceAuthPrompt', () => {
  it('matches rsibox code stderr GitHub device login format', () => {
    const stderr = [
      'Preparing VS Code…',
      '✓ VS Code installed',
      'Open https://github.com/login/device',
      'Enter code: ABCD-1234',
      'Waiting for GitHub authorization... It may take some time',
    ].join('\n');
    assert.deepEqual(parseDeviceAuthPrompt(stderr), {
      verificationUri: 'https://github.com/login/device',
      userCode: 'ABCD-1234',
    });
  });

  it('matches raw VS Code tunnel auth line', () => {
    const stderr = 'To grant access to the server, please log into https://github.com/login/device and use code WXYZ-9876';
    assert.deepEqual(parseDeviceAuthPrompt(stderr), {
      verificationUri: 'https://github.com/login/device',
      userCode: 'WXYZ-9876',
    });
  });

  it('matches rsibox login device auth format', () => {
    const line = 'Open https://rsibox.ai/device and enter code 1234-ABCD';
    assert.deepEqual(parseDeviceAuthPrompt(line), {
      verificationUri: 'https://rsibox.ai/device',
      userCode: '1234-ABCD',
    });
  });
});

describe('TTL & duration helpers', () => {
  it('parses life strings and computes urgency thresholds', () => {
    assert.equal(parseLifeToMs('4h'), 4 * 3_600_000);
    assert.equal(parseLifeToMs('1d12h'), 36 * 3_600_000);
    assert.equal(formatDurationMs(3_720_000), '1h 2m');

    const now = 1_000_000;
    const normal = formatTtl(now + 2 * 3_600_000, '4h', 'running', now);
    assert.equal(normal.urgency, 'normal');
    assert.equal(normal.pct, 50);

    const warn = formatTtl(now + 10 * 60_000, '1h', 'running', now);
    assert.equal(warn.urgency, 'warn');

    const critical = formatTtl(now + 2 * 60_000, '1h', 'running', now);
    assert.equal(critical.urgency, 'critical');

    const expired = formatTtl(now - 5_000, '1h', 'running', now);
    assert.equal(expired.urgency, 'expired');
    assert.equal(expired.text, 'Expired');
  });
});

describe('CLI argument builders', () => {
  it('builds exact rsibox box create arguments', () => {
    assert.deepEqual(
      buildCreateBoxArgs({
        name: 'train-run',
        cores: 8,
        memoryGiB: 32,
        diskGiB: 100,
        accelerator: 'h100',
        acceleratorCount: 2,
        life: '8h',
        network: 'gateway',
      }),
      [
        'box',
        'create',
        '--name',
        'train-run',
        '--cores',
        '8',
        '--memory',
        '32GiB',
        '--disk',
        '100GiB',
        '--accelerator',
        'h100:2',
        '--life',
        '8h',
        '--network',
        'gateway',
      ],
    );
  });

  it('builds exact code, package-set, upload, download, and exec arguments', () => {
    assert.deepEqual(buildCodeArgs('sbx_123'), [
      'code',
      'sbx_123',
      '--no-browser',
      '--accept-server-license-terms',
    ]);
    assert.deepEqual(buildPackageSetArgs('sbx_123', 'accelerator'), [
      'box',
      'package-set',
      'sbx_123',
      'accelerator',
    ]);
    assert.deepEqual(buildUploadArgs('sbx_123', '/tmp/a.py', '/root/workspace/a.py'), [
      'box',
      'upload',
      'sbx_123',
      '/tmp/a.py',
      '/root/workspace/a.py',
    ]);
    assert.deepEqual(buildDownloadArgs('sbx_123', '/root/workspace/out.log', '/tmp/out.log'), [
      'box',
      'download',
      'sbx_123',
      '/root/workspace/out.log',
      '/tmp/out.log',
    ]);
    assert.deepEqual(buildExecArgs('sbx_123', 'nvidia-smi'), [
      'box',
      'exec',
      'sbx_123',
      '--',
      'sh',
      '-lc',
      'nvidia-smi',
    ]);
  });
});

describe('classifyCliError', () => {
  it('distinguishes NOT_INSTALLED, NOT_AUTHENTICATED, and CLI_ERROR', () => {
    assert.equal(classifyCliError('ENOENT', ''), 'NOT_INSTALLED');
    assert.equal(
      classifyCliError(1, 'Error: run rsibox login or set RSIBOX_API_KEY: open ...'),
      'NOT_AUTHENTICATED',
    );
    assert.equal(
      classifyCliError(1, 'invalid RSI Box session; run rsibox login'),
      'NOT_AUTHENTICATED',
    );
    assert.equal(classifyCliError(1, 'quota exceeded'), 'CLI_ERROR');
  });
});

describe('parseBoxList region & tunnels', () => {
  it('parses optional region and tunnels while tolerating older CP payloads', () => {
    const raw = JSON.stringify({
      items: [
        {
          id: 'sb_multi_region',
          name: 'gpu-nb',
          state: 'running',
          project_id: 'proj_1',
          region: 'us-west-2',
          tunnels: [
            { host: 'abc123def456ghi789jkl012mn.rsibox.ai', port: 8888 },
            { host: 'other.rsibox.ai', port: 6006 },
          ],
          created_ms: 1700000010000,
          state_changed_ms: 1700000011000,
          spec: { runtime: 'sandbox-vm', network: 'gateway', cpu: { vcpus: 8, memory_mb: 32768 } },
        },
        {
          id: 'sb_legacy_cp',
          name: 'legacy-box',
          state: 'running',
          project_id: 'proj_1',
          created_ms: 1700000005000,
          state_changed_ms: 1700000006000,
          spec: { runtime: 'sandbox-vm', network: 'gateway', cpu: { vcpus: 2, memory_mb: 4096 } },
        },
      ],
    });

    const boxes = parseBoxList(raw);
    assert.equal(boxes.length, 2);
    assert.equal(boxes[0].id, 'sb_multi_region');
    assert.equal(boxes[0].region, 'us-west-2');
    assert.deepEqual(boxes[0].tunnels, [
      { host: 'abc123def456ghi789jkl012mn.rsibox.ai', port: 8888 },
      { host: 'other.rsibox.ai', port: 6006 },
    ]);
    assert.equal(hasBoxTunnelPort(boxes[0], 8888), true);
    assert.equal(hasBoxTunnelPort(boxes[0], 9999), false);

    assert.equal(boxes[1].id, 'sb_legacy_cp');
    assert.equal(boxes[1].region, undefined);
    assert.equal(boxes[1].tunnels, undefined);
    assert.equal(hasBoxTunnelPort(boxes[1], 8888), false);
  });
});

describe('buildJupyterArgs', () => {
  it('builds attach arguments for an existing box with --json --no-browser', () => {
    assert.deepEqual(buildJupyterArgs('sb_abc123'), [
      'jupyter',
      'sb_abc123',
      '--json',
      '--no-browser',
    ]);
  });

  it('builds create arguments with all optional flags', () => {
    assert.deepEqual(
      buildJupyterArgs(undefined, {
        accelerator: 'h100',
        acceleratorCount: 2,
        cores: 8,
        memoryGiB: 32,
        diskGiB: 100,
        life: '8h',
        name: 'nb-train',
        region: 'us-east-1',
        port: 8888,
        workspace: '/root/workspace',
      }),
      [
        'jupyter',
        '--json',
        '--no-browser',
        '--accelerator',
        'h100:2',
        '--cores',
        '8',
        '--memory',
        '32GiB',
        '--disk',
        '100GiB',
        '--life',
        '8h',
        '--name',
        'nb-train',
        '--region',
        'us-east-1',
        '--port',
        '8888',
        '--workspace',
        '/root/workspace',
      ],
    );
  });

  it('supports explicit string memory/disk and noBrowser=false', () => {
    assert.deepEqual(
      buildJupyterArgs('sb_999', {
        memory: '16GiB',
        disk: '80GiB',
        noBrowser: false,
      }),
      ['jupyter', 'sb_999', '--json', '--memory', '16GiB', '--disk', '80GiB'],
    );
  });
});

describe('parseJupyterConnectionInfo', () => {
  it('parses exact rsibox jupyter --json response', () => {
    const raw = JSON.stringify({
      box_id: 'sb_01j9abc123',
      url: 'https://01j9abc123def456ghi789jkl0.rsibox.ai',
      ws_url: 'wss://01j9abc123def456ghi789jkl0.rsibox.ai',
      token: 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567',
      tunnel_host: '01j9abc123def456ghi789jkl0.rsibox.ai',
      port: 8888,
      region: 'us-west-2',
      workspace: '/root/workspace',
      created: true,
    });

    const info = parseJupyterConnectionInfo(raw);
    assert.deepEqual(info, {
      boxId: 'sb_01j9abc123',
      url: 'https://01j9abc123def456ghi789jkl0.rsibox.ai',
      wsUrl: 'wss://01j9abc123def456ghi789jkl0.rsibox.ai',
      token: 'deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567',
      tunnelHost: '01j9abc123def456ghi789jkl0.rsibox.ai',
      port: 8888,
      region: 'us-west-2',
      workspace: '/root/workspace',
      created: true,
    });
  });

  it('derives defaults gracefully when optional fields are absent', () => {
    const raw = JSON.stringify({
      box_id: 'sb_attach_1',
      url: 'https://abc.rsibox.ai',
      token: 'secret-token-123',
    });

    const info = parseJupyterConnectionInfo(raw);
    assert.deepEqual(info, {
      boxId: 'sb_attach_1',
      url: 'https://abc.rsibox.ai',
      wsUrl: 'wss://abc.rsibox.ai',
      token: 'secret-token-123',
      tunnelHost: 'abc.rsibox.ai',
      port: 8888,
      workspace: '/root/workspace',
      created: false,
    });
    assert.equal(info.region, undefined);
  });

  it('rejects empty, malformed, or incomplete JSON payloads', () => {
    assert.throws(() => parseJupyterConnectionInfo(''), /empty output/);
    assert.throws(() => parseJupyterConnectionInfo('not-json'), /invalid JSON/);
    assert.throws(
      () => parseJupyterConnectionInfo(JSON.stringify({ url: 'https://x.rsibox.ai', token: 'abc' })),
      /missing "box_id"/,
    );
    assert.throws(
      () => parseJupyterConnectionInfo(JSON.stringify({ box_id: 'sb_1', url: 'ftp://bad', token: 'abc' })),
      /invalid "url"/,
    );
    assert.throws(
      () => parseJupyterConnectionInfo(JSON.stringify({ box_id: 'sb_1', url: 'https://x.rsibox.ai' })),
      /missing "token"/,
    );
  });
});
