import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RsiboxAPIError } from '@rsibox/sdk';
import {
  buildCodeEditorLink,
  buildCreateSandboxRequest,
  buildJupyterCreateSandboxRequest,
  buildRemoteTunnelUriString,
  classifySdkError,
  computeCodeTunnelName,
  formatAccelerator,
  formatDurationMs,
  isBoxCodeCompatible,
  isCodeBannerLine,
  isCodeTunnelReady,
  mapLifecycleEvents,
  mapProjectList,
  mapProjectOffers,
  mapSandboxList,
  parseAcceleratorSpec,
  parseCodePrepareOutput,
  parseCodeReadyLine,
  parseDeviceAuthPrompt,
  parseJupyterReadyOutput,
  parseSizeToMb,
  redactSecrets,
  stripCodeLogPrefix,
  validateJupyterPort,
  validateJupyterWorkspace,
} from '../src/parsers';

describe('SDK response mappers', () => {
  it('handles incomplete responses without assuming box compatibility', () => {
    assert.deepEqual(mapProjectList(null), []);
    assert.deepEqual(
      mapSandboxList({ items: [null, { id: 'sbx_unknown', state: 'running', spec: null }] }).map((box) => ({
        runtime: box.runtime,
        network: box.network,
        compatible: isBoxCodeCompatible(box).ok,
      })),
      [{ runtime: 'unknown', network: 'unknown', compatible: false }],
    );
    assert.deepEqual(mapProjectOffers({ gpus: null, limits: null }).gpus.offered, []);
    assert.deepEqual(mapLifecycleEvents(null), { items: [], truncated: false });
  });

  it('maps ProjectListResponse', () => {
    const projects = mapProjectList({
      items: [
        {
          id: 'proj_1',
          slug: 'default',
          name: 'Default Project',
          created_at: 1700000000,
          active_sandboxes: 1,
          api_keys: 2,
          spent_30d_micro: 0,
        },
        {
          id: 'proj_2',
          slug: 'gpu-lab',
          name: '',
          created_at: 1700001000,
          active_sandboxes: 0,
          api_keys: 0,
          spent_30d_micro: 0,
        },
      ],
    });
    assert.equal(projects.length, 2);
    assert.deepEqual(projects[0], {
      id: 'proj_1',
      slug: 'default',
      name: 'Default Project',
      createdAt: 1700000000,
    });
    assert.equal(projects[1]?.name, 'gpu-lab');
  });

  it('maps ProjectOffersResponse including nullable limits', () => {
    const offers = mapProjectOffers({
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
    assert.equal(offers.project, 'gpu-lab');
    assert.deepEqual(offers.gpus.offered, ['h100', 'b200']);
    assert.equal(offers.gpus.perGpuLimits[0]?.vcpus, 16);
    assert.equal(offers.limits.maxSandboxes, 10);
    assert.equal(offers.limits.maxAccelerators, 4);
    assert.equal(offers.limits.maxLifeSeconds, 86400);

    const nullable = mapProjectOffers({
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
    assert.equal(nullable.limits.maxAccelerators, null);
    assert.equal(nullable.limits.maxLifeSeconds, null);
  });

  it('maps and sorts active boxes ahead of terminated boxes, including region', () => {
    const boxes = mapSandboxList({
      items: [
        {
          id: 'sbx_old',
          name: 'old-box',
          state: 'terminated',
          lifecycle_seq: 3,
          state_reason_code: null,
          state_reason: null,
          project_id: 'proj_1',
          network: 'gateway',
          allowed_hosts: [],
          created_ms: 1700000005000,
          state_changed_ms: 1700000010000,
          terminated_ms: 1700000010000,
          retry_count: 0,
          spec: {
            runtime: 'sandbox-vm',
            network: 'gateway',
            disk_mb: 51200,
            cpu: { vcpus: 2, memory_mb: 4096 },
          },
        },
        {
          id: 'sbx_gpu',
          name: 'train-h100',
          state: 'running',
          lifecycle_seq: 2,
          state_reason_code: null,
          state_reason: null,
          project_id: 'proj_1',
          region: 'us-west-2',
          network: 'gateway',
          allowed_hosts: [],
          created_ms: 1700000001000,
          state_changed_ms: 1700000002000,
          terminated_ms: null,
          retry_count: 0,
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
          lifecycle_seq: 1,
          state_reason_code: null,
          state_reason: null,
          project_id: 'proj_1',
          network: 'none',
          allowed_hosts: [],
          created_ms: 1700000003000,
          state_changed_ms: 1700000003000,
          terminated_ms: null,
          retry_count: 0,
          spec: {
            runtime: 'sandbox-vm',
            network: 'none',
            disk_mb: 8192,
            cpu: { vcpus: 4, memory_mb: 8192 },
          },
        },
      ],
      next_cursor: null,
    });

    assert.deepEqual(
      boxes.map((b) => b.id),
      ['sbx_gpu', 'sbx_creating', 'sbx_old'],
    );
    assert.equal(boxes[0]!.region, 'us-west-2');
    assert.equal(formatAccelerator(boxes[0]!.accelerator), 'H100 ×2');
    assert.equal(isBoxCodeCompatible(boxes[0]!).ok, true);
    assert.equal(isBoxCodeCompatible(boxes[1]!).ok, false);
    assert.equal(isBoxCodeCompatible(boxes[2]!).ok, false);
  });

  it('maps SandboxLifecycleEventsResponse', () => {
    const res = mapLifecycleEvents({
      items: [
        { seq: 1, state: 'requested', ts_ms: 1000, reason: null, reason_code: null },
        { seq: 2, state: 'running', ts_ms: 3500, reason: 'ready', reason_code: null },
      ],
      truncated: false,
    });
    assert.equal(res.truncated, false);
    assert.equal(res.items.length, 2);
    assert.equal(res.items[1]?.reason, 'ready');
  });
});

describe('SDK request builders & validators', () => {
  it('does not round fractional CPU or accelerator counts down to zero', () => {
    assert.equal(buildCreateSandboxRequest({ cores: 0.5 }).spec?.cpu?.vcpus, undefined);
    assert.equal(buildJupyterCreateSandboxRequest({ cores: 0.5 }).spec?.cpu?.vcpus, 2);
    assert.deepEqual(parseAcceleratorSpec('h100', 0.5), { model: 'h100', count: 1 });
  });

  it('parses sizes and accelerator specs', () => {
    assert.equal(parseSizeToMb('4GiB'), 4096);
    assert.equal(parseSizeToMb('512MiB'), 512);
    assert.equal(parseSizeToMb('1TiB'), 1024 * 1024);
    assert.equal(parseSizeToMb('100GB'), Math.round((100 * 1_000_000_000) / (1024 * 1024)));
    assert.equal(parseSizeToMb('invalid'), null);

    assert.deepEqual(parseAcceleratorSpec('h100', 2), { model: 'h100', count: 2 });
    assert.deepEqual(parseAcceleratorSpec('H100:4'), { model: 'h100', count: 4 });
    assert.deepEqual(parseAcceleratorSpec('class=cuda:2'), { class: 'cuda', count: 2 });
    assert.throws(() => parseAcceleratorSpec('class=unknown'));
    assert.throws(() => parseAcceleratorSpec('h100:0'));
  });

  it('builds CreateSandboxRequest for general boxes and Jupyter boxes', () => {
    assert.deepEqual(
      buildCreateSandboxRequest({
        name: 'train-run',
        cores: 8,
        memoryGiB: 32,
        diskGiB: 100,
        accelerator: 'h100',
        acceleratorCount: 2,
        life: '8h',
        network: 'gateway',
      }),
      {
        name: 'train-run',
        spec: {
          runtime: 'sandbox-vm',
          cpu: { vcpus: 8, memory_mb: 32768 },
          disk_mb: 102400,
          accelerator: { model: 'h100', count: 2 },
          life: '8h',
          network: 'gateway',
        },
      },
    );

    assert.deepEqual(
      buildJupyterCreateSandboxRequest({ accelerator: 'h100', name: 'nb-gpu' }),
      {
        name: 'nb-gpu',
        spec: {
          runtime: 'sandbox-vm',
          network: 'gateway',
          cpu: { vcpus: 2, memory_mb: 4096 },
          disk_mb: 51200,
          life: '24h',
          accelerator: { model: 'h100', count: 1 },
        },
      },
    );

    assert.throws(() => buildJupyterCreateSandboxRequest({ accelerator: 'class=mps' }));
  });

  it('validates Jupyter ports and workspaces', () => {
    assert.equal(validateJupyterPort(undefined), 8888);
    assert.equal(validateJupyterPort(9000), 9000);
    assert.throws(() => validateJupyterPort(0));
    assert.throws(() => validateJupyterPort(70000));

    assert.equal(validateJupyterWorkspace(undefined), '/root/workspace');
    assert.equal(validateJupyterWorkspace('/root/workspace/../work'), '/root/work');
    assert.throws(() => validateJupyterWorkspace('relative/path'));
    assert.throws(() => validateJupyterWorkspace('/root/bad\npath'));
  });
});

describe('Guest script output parsers', () => {
  it('parses RSIBOX_JUPYTER_READY output and rejects invalid tokens', () => {
    const token = 'a'.repeat(64);
    assert.deepEqual(
      parseJupyterReadyOutput(`starting...\nRSIBOX_JUPYTER_READY {"token":"${token}","reused":true}\n`),
      { token, reused: true },
    );
    assert.throws(() => parseJupyterReadyOutput('no ready line'), /did not report readiness/);
    assert.throws(
      () => parseJupyterReadyOutput('RSIBOX_JUPYTER_READY {"token":"short","reused":false}'),
      /Invalid Jupyter authentication token/,
    );
  });

  it('parses VS Code prepare and RSIBOX_CODE_READY outputs and percent-encodes workspace paths', () => {
    const prep = parseCodePrepareOutput(
      '{"license_accepted":true,"tunnel":{"name":"rsi-0123456789abcdef","tunnel":"Connected","has_editor_link":true}}\n',
    );
    assert.equal(prep.licenseAccepted, true);
    assert.equal(isCodeTunnelReady(prep.tunnel), true);

    const ready = parseCodeReadyLine(
      'RSIBOX_CODE_READY {"name":"rsi-0123456789abcdef","tunnel":"Connected"}',
    );
    assert.equal(ready?.name, 'rsi-0123456789abcdef');
    assert.equal(parseCodeReadyLine('normal output'), null);

    assert.deepEqual(buildCodeEditorLink('rsi-0123456789abcdef'), {
      url: 'https://vscode.dev/tunnel/rsi-0123456789abcdef/root/workspace',
      tunnelName: 'rsi-0123456789abcdef',
      remoteFolder: '/root/workspace',
    });
    assert.deepEqual(buildCodeEditorLink('rsi-0123456789abcdef', '/root/my lab/nb#1?v=2'), {
      url: 'https://vscode.dev/tunnel/rsi-0123456789abcdef/root/my%20lab/nb%231%3Fv%3D2',
      tunnelName: 'rsi-0123456789abcdef',
      remoteFolder: '/root/my lab/nb#1?v=2',
    });
    assert.equal(
      buildRemoteTunnelUriString('rsi-a1b2c3d4e5f67890', '/root/workspace'),
      'vscode-remote://tunnel+rsi-a1b2c3d4e5f67890/root/workspace',
    );
    assert.equal(
      buildRemoteTunnelUriString('rsi-a1b2c3d4e5f67890', '/root/my project/100%#a?b=1'),
      'vscode-remote://tunnel+rsi-a1b2c3d4e5f67890/root/my%20project/100%25%23a%3Fb%3D1',
    );

    const deterministic = computeCodeTunnelName('https://rsibox.ai', 'default', 'sbx_123');
    assert.match(deterministic, /^rsi-[0-9a-f]{16}$/);
    assert.equal(
      deterministic,
      computeCodeTunnelName('https://rsibox.ai', 'default', 'sbx_123'),
    );

    assert.deepEqual(stripCodeLogPrefix('[2026-01-01 00:00:00] info Connected'), {
      level: 'info',
      text: 'Connected',
    });
    assert.equal(isCodeBannerLine('* Visual Studio Code Server'), true);
    assert.equal(isCodeBannerLine('Tunnel connected'), false);
  });

  it('allowlists only trusted GitHub/Microsoft device-auth verification URLs', () => {
    assert.deepEqual(
      parseDeviceAuthPrompt(
        'To grant access to the server, please log into https://github.com/login/device and use code WXYZ-9876',
      ),
      { verificationUri: 'https://github.com/login/device', userCode: 'WXYZ-9876' },
    );
    assert.deepEqual(
      parseDeviceAuthPrompt('Open https://GitHub.com/login/device/\nEnter code: abcd-1234'),
      { verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234' },
    );
    assert.deepEqual(
      parseDeviceAuthPrompt('Open https://microsoft.com/devicelogin and enter code MSFT-1111'),
      { verificationUri: 'https://microsoft.com/devicelogin', userCode: 'MSFT-1111' },
    );
    assert.deepEqual(
      parseDeviceAuthPrompt(
        'log into https://login.microsoftonline.com/common/oauth2/deviceauth and use code AAD-2222',
      ),
      {
        verificationUri: 'https://login.microsoftonline.com/common/oauth2/deviceauth',
        userCode: 'AAD-2222',
      },
    );

    // Reject phishing / untrusted URLs, query parameters, userinfo, and unexpected paths
    const untrusted = [
      'Open https://evil.example/login/device and enter code PHISH-1',
      'To grant access, please log into https://github.com.evil.example/login/device and use code PHISH-2',
      'Open https://github.com@evil.example/login/device\nEnter code: PHISH-3',
      'Open https://github.com/login/device?redirect=https://evil.example and enter code PHISH-4',
      'Open https://rsibox.ai/device and enter code PHISH-5',
      'Open https://github.com/login/other and enter code PHISH-6',
    ];
    for (const line of untrusted) {
      assert.equal(parseDeviceAuthPrompt(line), null, `expected rejection for: ${line}`);
    }

    // An earlier untrusted line in the rolling log window must not mask a later trusted prompt
    assert.deepEqual(
      parseDeviceAuthPrompt(
        'Open https://evil.example/login/device and enter code BAD-0000\n' +
          'To grant access, please log into https://github.com/login/device and use code GOOD-9999',
      ),
      { verificationUri: 'https://github.com/login/device', userCode: 'GOOD-9999' },
    );
  });
});

describe('Duration formatting, error classification & secret redaction', () => {
  it('formats durations cleanly', () => {
    assert.equal(formatDurationMs(3_720_000), '1h 2m');
    assert.equal(formatDurationMs(65_000), '1m 5s');
    assert.equal(formatDurationMs(0), '0s');
  });

  it('classifies SDK errors into NOT_AUTHENTICATED, CANCELLED, and API_ERROR', () => {
    assert.equal(
      classifySdkError(new RsiboxAPIError({ status: 401, code: 'unauthorized', detail: 'bad key' })),
      'NOT_AUTHENTICATED',
    );
    assert.equal(
      classifySdkError(new Error('no RSIBox credentials found; run rsibox login or set RSIBOX_API_KEY')),
      'NOT_AUTHENTICATED',
    );
    assert.equal(
      classifySdkError(new RsiboxAPIError({ status: 429, code: 'quota', detail: 'limit hit' })),
      'API_ERROR',
    );
    assert.equal(classifySdkError(new Error('aborted'), true), 'CANCELLED');
  });

  it('redacts tokens, headers, env vars, single-quoted dicts, API key prefixes, and explicit secrets', () => {
    const line = [
      'Ready at https://a.rsibox.ai/lab?token=sec_123&x=1',
      'token=standalone_tok',
      'JUPYTER_TOKEN=jup_env_secret',
      'JUPYTER_TOKEN="jup_quoted_secret"',
      '{"token":"sec_456"}',
      "{'token': 'single_quoted_789'}",
      'Authorization: token sec_789',
      'Authorization: Bearer sk_live_abc',
      'Proxy-Authorization: Bearer node_proxy_secret',
      'RSIBOX_API_KEY=rsibox_live_key999',
      'alt=rsi_shortkey123',
      'tunnel=rsi-0123456789abcdef',
      'custom=explicit_secret_value',
    ].join(' ');

    const redacted = redactSecrets(line, ['explicit_secret_value']);
    for (const leaked of [
      'sec_123',
      'standalone_tok',
      'jup_env_secret',
      'jup_quoted_secret',
      'sec_456',
      'single_quoted_789',
      'sec_789',
      'sk_live_abc',
      'node_proxy_secret',
      'rsibox_live_key999',
      'rsi_shortkey123',
      'explicit_secret_value',
    ]) {
      assert.equal(redacted.includes(leaked), false, `expected secret "${leaked}" to be redacted in: ${redacted}`);
    }

    assert.ok(redacted.includes('https://a.rsibox.ai/lab?token=<redacted>&x=1'));
    assert.ok(redacted.includes('token=<redacted>'));
    assert.ok(redacted.includes('JUPYTER_TOKEN=<redacted>'));
    assert.ok(redacted.includes('JUPYTER_TOKEN="<redacted>"'));
    assert.ok(redacted.includes('"token":"<redacted>"'));
    assert.ok(redacted.includes("'token': '<redacted>'"));
    assert.ok(redacted.includes('Authorization: token <redacted>'));
    assert.ok(redacted.includes('Authorization: Bearer <redacted>'));
    assert.ok(redacted.includes('Proxy-Authorization: Bearer <redacted>'));
    assert.ok(redacted.includes('RSIBOX_API_KEY=<redacted>'));
    assert.ok(redacted.includes('alt=<redacted>'));
    assert.ok(redacted.includes('tunnel=rsi-0123456789abcdef'));
    assert.ok(redacted.includes('custom=<redacted>'));
  });
});
