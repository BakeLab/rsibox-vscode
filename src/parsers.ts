export interface RsiboxProject {
  id: string;
  slug: string;
  name: string;
  createdAt: number;
}

export interface RsiboxPerGpuLimit {
  vcpus: number;
  memoryMb: number;
  diskMb: number;
}

export interface RsiboxProjectOffers {
  project: string;
  gpus: {
    models: string[];
    classes: string[];
    offered: string[];
    perGpuLimits: RsiboxPerGpuLimit[];
  };
  limits: {
    maxSandboxes: number;
    maxAccelerators: number | null;
    maxVcpus: number | null;
    maxMemoryMb: number | null;
    maxLifeSeconds: number | null;
  };
}

export interface RsiboxAccelerator {
  model?: string;
  class?: string;
  count: number;
}

export interface RsiboxTunnel {
  host?: string;
  port?: number;
}

export interface RsiboxBox {
  id: string;
  name: string;
  state: string;
  stateReason: string | null;
  stateReasonCode: string | null;
  projectId: string;
  region?: string;
  tunnels?: RsiboxTunnel[];
  network: 'gateway' | 'none' | string;
  allowedHosts: string[] | null;
  runtime: string;
  vcpus: number | string | null;
  memoryMb: number | null;
  diskMb: number | null;
  accelerator: RsiboxAccelerator | null;
  life: string | null;
  expiresMs: number | null;
  createdMs: number;
  stateChangedMs: number;
  terminatedMs: number | null;
}

export interface RsiboxLifecycleEvent {
  seq: number;
  state: string;
  tsMs: number;
  nodeId: string | null;
  reason: string | null;
  reasonCode: string | null;
}

export interface RsiboxLifecycleEventsResult {
  items: RsiboxLifecycleEvent[];
  truncated: boolean;
}

export interface CodeTunnelLink {
  url: string;
  tunnelName: string;
  remoteFolder: string;
}

export interface DeviceAuthPrompt {
  verificationUri: string;
  userCode: string;
}

export interface CreateBoxInput {
  name?: string;
  cores?: number;
  memoryGiB?: number;
  diskGiB?: number;
  accelerator?: string;
  acceleratorCount?: number;
  life?: string;
  region?: string;
  network?: 'gateway' | 'none';
}

export interface JupyterStartOptions {
  accelerator?: string;
  acceleratorCount?: number;
  cores?: number;
  memoryGiB?: number;
  memory?: string;
  diskGiB?: number;
  disk?: string;
  life?: string;
  name?: string;
  region?: string;
  port?: number;
  workspace?: string;
  noBrowser?: boolean;
}

export interface JupyterConnectionInfo {
  boxId: string;
  url: string;
  wsUrl: string;
  token: string;
  tunnelHost: string;
  port: number;
  region?: string;
  workspace: string;
  created: boolean;
}

export type PackageSetName = 'accelerator' | 'docker';

export type CliErrorKind = 'NOT_INSTALLED' | 'NOT_AUTHENTICATED' | 'CLI_ERROR';

export interface TtlInfo {
  text: string;
  remainingMs: number | null;
  totalMs: number | null;
  pct: number | null;
  urgency: 'normal' | 'warn' | 'critical' | 'expired' | 'none';
}

const ACTIVE_STATES = new Set(['running', 'creating', 'scheduled', 'queued', 'requested', 'powering_off']);
const TERMINAL_STATES = new Set(['terminated', 'failed', 'stopped', 'powered_off', 'terminating']);

export function isActiveBoxState(state: string): boolean {
  return ACTIVE_STATES.has(state);
}

export function isTerminalBoxState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

export function parseProjectList(raw: string): RsiboxProject[] {
  const parsed = JSON.parse(raw) as { items?: unknown[] } | unknown[];
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
  const projects: RsiboxProject[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const slug = typeof rec.slug === 'string' ? rec.slug : '';
    if (!slug) {
      continue;
    }
    projects.push({
      id: typeof rec.id === 'string' ? rec.id : slug,
      slug,
      name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : slug,
      createdAt: typeof rec.created_at === 'number' ? rec.created_at : 0,
    });
  }
  return projects;
}

export function parseProjectOffers(raw: string): RsiboxProjectOffers {
  const rec = JSON.parse(raw) as Record<string, unknown>;
  const gpusRec = (rec.gpus && typeof rec.gpus === 'object' ? rec.gpus : {}) as Record<string, unknown>;
  const limitsRec = (rec.limits && typeof rec.limits === 'object' ? rec.limits : {}) as Record<string, unknown>;

  const stringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];

  const optNumber = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  const perGpuLimits: RsiboxPerGpuLimit[] = [];
  if (Array.isArray(gpusRec.per_gpu_limits)) {
    for (const entry of gpusRec.per_gpu_limits) {
      if (entry && typeof entry === 'object') {
        const e = entry as Record<string, unknown>;
        perGpuLimits.push({
          vcpus: typeof e.vcpus === 'number' ? e.vcpus : 0,
          memoryMb: typeof e.memory_mb === 'number' ? e.memory_mb : 0,
          diskMb: typeof e.disk_mb === 'number' ? e.disk_mb : 0,
        });
      }
    }
  }

  return {
    project: typeof rec.project === 'string' ? rec.project : '',
    gpus: {
      models: stringArray(gpusRec.models),
      classes: stringArray(gpusRec.classes),
      offered: stringArray(gpusRec.offered),
      perGpuLimits,
    },
    limits: {
      maxSandboxes: typeof limitsRec.max_sandboxes === 'number' ? limitsRec.max_sandboxes : 0,
      maxAccelerators: optNumber(limitsRec.max_accelerators),
      maxVcpus: optNumber(limitsRec.max_vcpus),
      maxMemoryMb: optNumber(limitsRec.max_memory_mb),
      maxLifeSeconds: optNumber(limitsRec.max_life_seconds),
    },
  };
}

export function parseBoxList(raw: string): RsiboxBox[] {
  const parsed = JSON.parse(raw) as { items?: unknown[] } | unknown[];
  const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
  const boxes: RsiboxBox[] = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id : '';
    if (!id) {
      continue;
    }
    const spec = (rec.spec && typeof rec.spec === 'object' ? rec.spec : {}) as Record<string, unknown>;
    const cpu = (spec.cpu && typeof spec.cpu === 'object' ? spec.cpu : {}) as Record<string, unknown>;
    const accRec = spec.accelerator && typeof spec.accelerator === 'object'
      ? (spec.accelerator as Record<string, unknown>)
      : null;

    let accelerator: RsiboxAccelerator | null = null;
    if (accRec) {
      const model = typeof accRec.model === 'string' && accRec.model ? accRec.model : undefined;
      const cls = typeof accRec.class === 'string' && accRec.class ? accRec.class : undefined;
      const count = typeof accRec.count === 'number' && accRec.count > 0 ? accRec.count : 1;
      if (model || cls) {
        accelerator = { model, class: cls, count };
      }
    }

    const allowedHostsRaw = rec.allowed_hosts ?? spec.allowed_hosts;
    const allowedHosts = Array.isArray(allowedHostsRaw)
      ? allowedHostsRaw.filter((h): h is string => typeof h === 'string')
      : null;

    const vcpusRaw = cpu.vcpus;
    const vcpus = typeof vcpusRaw === 'number' || typeof vcpusRaw === 'string' ? vcpusRaw : null;

    const regionRaw = typeof rec.region === 'string' && rec.region.trim()
      ? rec.region.trim()
      : typeof spec.region === 'string' && spec.region.trim()
        ? spec.region.trim()
        : undefined;

    const tunnelsRaw = rec.tunnels ?? spec.tunnels;
    let tunnels: RsiboxTunnel[] | undefined;
    if (Array.isArray(tunnelsRaw)) {
      const parsedTunnels: RsiboxTunnel[] = [];
      for (const entry of tunnelsRaw) {
        if (!entry || typeof entry !== 'object') {
          continue;
        }
        const t = entry as Record<string, unknown>;
        const host = typeof t.host === 'string' && t.host.trim() ? t.host.trim() : undefined;
        const port = typeof t.port === 'number' && Number.isFinite(t.port) ? t.port : undefined;
        if (host !== undefined || port !== undefined) {
          parsedTunnels.push({
            ...(host !== undefined ? { host } : {}),
            ...(port !== undefined ? { port } : {}),
          });
        }
      }
      tunnels = parsedTunnels;
    }

    boxes.push({
      id,
      name: typeof rec.name === 'string' ? rec.name : '',
      state: typeof rec.state === 'string' ? rec.state : 'unknown',
      stateReason: typeof rec.state_reason === 'string' ? rec.state_reason : null,
      stateReasonCode: typeof rec.state_reason_code === 'string' ? rec.state_reason_code : null,
      projectId: typeof rec.project_id === 'string' ? rec.project_id : '',
      ...(regionRaw !== undefined ? { region: regionRaw } : {}),
      ...(tunnels !== undefined ? { tunnels } : {}),
      network: typeof rec.network === 'string'
        ? rec.network
        : typeof spec.network === 'string'
          ? spec.network
          : 'gateway',
      allowedHosts,
      runtime: typeof spec.runtime === 'string' ? spec.runtime : 'sandbox-vm',
      vcpus,
      memoryMb: typeof cpu.memory_mb === 'number' ? cpu.memory_mb : null,
      diskMb: typeof spec.disk_mb === 'number' ? spec.disk_mb : null,
      accelerator,
      life: typeof spec.life === 'string' && spec.life ? spec.life : null,
      expiresMs: typeof spec.expires_ms === 'number' ? spec.expires_ms : null,
      createdMs: typeof rec.created_ms === 'number' ? rec.created_ms : 0,
      stateChangedMs: typeof rec.state_changed_ms === 'number' ? rec.state_changed_ms : 0,
      terminatedMs: typeof rec.terminated_ms === 'number' ? rec.terminated_ms : null,
    });
  }

  // Sort active boxes first (running before creating), then newest first
  const stateRank = (state: string): number => {
    if (state === 'running') {
      return 0;
    }
    if (ACTIVE_STATES.has(state)) {
      return 1;
    }
    return 2;
  };

  boxes.sort((a, b) => {
    const rankDiff = stateRank(a.state) - stateRank(b.state);
    if (rankDiff !== 0) {
      return rankDiff;
    }
    return b.createdMs - a.createdMs;
  });

  return boxes;
}

export function parseBoxEvents(raw: string): RsiboxLifecycleEventsResult {
  const parsed = JSON.parse(raw) as { items?: unknown[]; truncated?: boolean };
  const items: RsiboxLifecycleEvent[] = [];
  if (Array.isArray(parsed?.items)) {
    for (const entry of parsed.items) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const e = entry as Record<string, unknown>;
      items.push({
        seq: typeof e.seq === 'number' ? e.seq : 0,
        state: typeof e.state === 'string' ? e.state : '',
        tsMs: typeof e.ts_ms === 'number' ? e.ts_ms : 0,
        nodeId: typeof e.node_id === 'string' ? e.node_id : null,
        reason: typeof e.reason === 'string' ? e.reason : null,
        reasonCode: typeof e.reason_code === 'string' ? e.reason_code : null,
      });
    }
  }
  return {
    items,
    truncated: Boolean(parsed?.truncated),
  };
}

const VSCODE_TUNNEL_URL_RE = /https:\/\/vscode\.dev\/tunnel\/([a-zA-Z0-9_-]{1,64})(\/[^\s]*)?/;

export function parseCodeEditorUrl(stdout: string): CodeTunnelLink | null {
  const match = VSCODE_TUNNEL_URL_RE.exec(stdout);
  if (!match) {
    return null;
  }
  const tunnelName = match[1];
  const remoteFolder = match[2] && match[2].length > 0 ? match[2] : '/root/workspace';
  return {
    url: match[0],
    tunnelName,
    remoteFolder,
  };
}

// Matches:
// 1. rsibox code stderr format (cmd/bb/code_tunnel.go):
//    "Open https://github.com/login/device\nEnter code: ABCD-1234"
// 2. Raw VS Code tunnel format:
//    "To grant access to the server, please log into https://github.com/login/device and use code ABCD-1234"
// 3. rsibox login device auth format (cmd/bb/rsibox_auth.go):
//    "Open https://rsibox.ai/device and enter code ABCD-1234"
const DEVICE_AUTH_PATTERNS: RegExp[] = [
  /Open\s+(https:\/\/\S+)[\r\n]+\s*Enter code:\s*([A-Z0-9-]+)/i,
  /log into\s+(https:\/\/\S+)\s+and use code\s+([A-Z0-9-]+)/i,
  /Open\s+(https:\/\/\S+)\s+and enter code\s+([A-Z0-9-]+)/i,
];

export function parseDeviceAuthPrompt(text: string): DeviceAuthPrompt | null {
  for (const pattern of DEVICE_AUTH_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      return {
        verificationUri: match[1].replace(/[.,;)]+$/, ''),
        userCode: match[2].toUpperCase(),
      };
    }
  }
  return null;
}

export function parseLifeToMs(life: string | null | undefined): number | null {
  if (!life) {
    return null;
  }
  const trimmed = life.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  const tokenRe = /(\d+)\s*(d|h|m|s)/g;
  let totalMs = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(trimmed)) !== null) {
    matched = true;
    const value = Number.parseInt(match[1], 10);
    const unit = match[2];
    if (unit === 'd') {
      totalMs += value * 86_400_000;
    } else if (unit === 'h') {
      totalMs += value * 3_600_000;
    } else if (unit === 'm') {
      totalMs += value * 60_000;
    } else if (unit === 's') {
      totalMs += value * 1_000;
    }
  }
  return matched && totalMs > 0 ? totalMs : null;
}

export function formatDurationMs(ms: number): string {
  if (ms <= 0) {
    return '0s';
  }
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return minutes < 15 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export function formatTtl(
  expiresMs: number | null,
  life: string | null,
  state: string,
  nowMs: number = Date.now(),
): TtlInfo {
  if (isTerminalBoxState(state)) {
    return { text: '—', remainingMs: null, totalMs: null, pct: null, urgency: 'none' };
  }
  if (expiresMs === null) {
    return {
      text: life ? `${life} (pending)` : 'Unlimited',
      remainingMs: null,
      totalMs: parseLifeToMs(life),
      pct: null,
      urgency: 'none',
    };
  }
  const remainingMs = expiresMs - nowMs;
  const totalMs = parseLifeToMs(life);
  if (remainingMs <= 0) {
    return {
      text: 'Expired',
      remainingMs: 0,
      totalMs,
      pct: 0,
      urgency: 'expired',
    };
  }
  const pct = totalMs && totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : null;
  let urgency: TtlInfo['urgency'] = 'normal';
  if (remainingMs < 5 * 60_000) {
    urgency = 'critical';
  } else if (remainingMs < 15 * 60_000) {
    urgency = 'warn';
  }
  return {
    text: formatDurationMs(remainingMs),
    remainingMs,
    totalMs,
    pct,
    urgency,
  };
}

export function formatMemoryMb(mb: number | null | undefined): string {
  if (mb === null || mb === undefined || !Number.isFinite(mb) || mb <= 0) {
    return '—';
  }
  if (mb >= 1024) {
    const gib = mb / 1024;
    return Number.isInteger(gib) ? `${gib} GiB` : `${gib.toFixed(1)} GiB`;
  }
  return `${mb} MiB`;
}

export function formatAccelerator(acc: RsiboxAccelerator | null | undefined): string | null {
  if (!acc) {
    return null;
  }
  const label = acc.model
    ? acc.model.toUpperCase()
    : acc.class
      ? acc.class.toUpperCase()
      : 'GPU';
  return `${label} ×${acc.count}`;
}

export function hasBoxTunnelPort(box: RsiboxBox, port: number): boolean {
  return Array.isArray(box.tunnels) && box.tunnels.some((t) => t.port === port);
}

export function isBoxCodeCompatible(box: RsiboxBox): { ok: boolean; reason?: string } {
  if (isTerminalBoxState(box.state)) {
    return { ok: false, reason: `Box is ${box.state}; VS Code requires an active Box.` };
  }
  if (box.runtime && box.runtime !== 'sandbox-vm') {
    return { ok: false, reason: `VS Code requires a Linux sandbox-vm Box (got ${box.runtime}).` };
  }
  if (box.network !== 'gateway') {
    return { ok: false, reason: 'VS Code requires gateway networking (--network gateway).' };
  }
  if (box.allowedHosts && box.allowedHosts.length > 0 && !box.allowedHosts.includes('*')) {
    return { ok: false, reason: 'VS Code requires unrestricted gateway networking.' };
  }
  return { ok: true };
}

function formatGiBFlag(gib: number): string {
  return Number.isInteger(gib) ? `${gib}GiB` : `${Math.round(gib * 1024)}MiB`;
}

export function buildCreateBoxArgs(input: CreateBoxInput): string[] {
  const args: string[] = ['box', 'create'];
  if (input.name && input.name.trim()) {
    args.push('--name', input.name.trim());
  }
  if (input.cores !== undefined && Number.isFinite(input.cores) && input.cores > 0) {
    args.push('--cores', String(Math.floor(input.cores)));
  }
  if (input.memoryGiB !== undefined && Number.isFinite(input.memoryGiB) && input.memoryGiB > 0) {
    args.push('--memory', formatGiBFlag(input.memoryGiB));
  }
  if (input.diskGiB !== undefined && Number.isFinite(input.diskGiB) && input.diskGiB > 0) {
    args.push('--disk', formatGiBFlag(input.diskGiB));
  }
  if (input.accelerator && input.accelerator.trim()) {
    const count = input.acceleratorCount && input.acceleratorCount > 1 ? Math.floor(input.acceleratorCount) : 1;
    const spec = count > 1 ? `${input.accelerator.trim()}:${count}` : input.accelerator.trim();
    args.push('--accelerator', spec);
  }
  if (input.life && input.life.trim()) {
    args.push('--life', input.life.trim());
  }
  if (input.region && input.region.trim()) {
    args.push('--region', input.region.trim());
  }
  if (input.network) {
    args.push('--network', input.network);
  }
  return args;
}

export function buildJupyterArgs(boxId?: string, opts?: JupyterStartOptions): string[] {
  const args: string[] = ['jupyter'];
  if (boxId && boxId.trim()) {
    args.push(boxId.trim());
  }
  args.push('--json');
  if (opts?.noBrowser !== false) {
    args.push('--no-browser');
  }
  if (opts?.accelerator && opts.accelerator.trim()) {
    const acc = opts.accelerator.trim();
    const count = opts.acceleratorCount && opts.acceleratorCount > 1 ? Math.floor(opts.acceleratorCount) : 1;
    const spec = count > 1 && !acc.includes(':') ? `${acc}:${count}` : acc;
    args.push('--accelerator', spec);
  }
  if (opts?.cores !== undefined && Number.isFinite(opts.cores) && opts.cores > 0) {
    args.push('--cores', String(Math.floor(opts.cores)));
  }
  if (opts?.memory && opts.memory.trim()) {
    args.push('--memory', opts.memory.trim());
  } else if (opts?.memoryGiB !== undefined && Number.isFinite(opts.memoryGiB) && opts.memoryGiB > 0) {
    args.push('--memory', formatGiBFlag(opts.memoryGiB));
  }
  if (opts?.disk && opts.disk.trim()) {
    args.push('--disk', opts.disk.trim());
  } else if (opts?.diskGiB !== undefined && Number.isFinite(opts.diskGiB) && opts.diskGiB > 0) {
    args.push('--disk', formatGiBFlag(opts.diskGiB));
  }
  if (opts?.life && opts.life.trim()) {
    args.push('--life', opts.life.trim());
  }
  if (opts?.name && opts.name.trim()) {
    args.push('--name', opts.name.trim());
  }
  if (opts?.region && opts.region.trim()) {
    args.push('--region', opts.region.trim());
  }
  if (opts?.port !== undefined && Number.isFinite(opts.port) && opts.port > 0) {
    args.push('--port', String(Math.floor(opts.port)));
  }
  if (opts?.workspace && opts.workspace.trim()) {
    args.push('--workspace', opts.workspace.trim());
  }
  return args;
}

export function parseJupyterConnectionInfo(raw: string): JupyterConnectionInfo {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('rsibox jupyter returned empty output.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Fallback if non-JSON lines preceded the JSON object on stdout
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) {
      throw new Error(`rsibox jupyter returned invalid JSON: ${trimmed.slice(0, 200)}`);
    }
    try {
      parsed = JSON.parse(trimmed.slice(start, end + 1));
    } catch (err) {
      throw new Error(
        `rsibox jupyter returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('rsibox jupyter JSON payload must be an object.');
  }

  const rec = parsed as Record<string, unknown>;
  const boxId = typeof rec.box_id === 'string' ? rec.box_id.trim() : '';
  const url = typeof rec.url === 'string' ? rec.url.trim() : '';
  const token = typeof rec.token === 'string' ? rec.token.trim() : '';

  if (!boxId) {
    throw new Error('rsibox jupyter JSON response is missing "box_id".');
  }
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error(`rsibox jupyter JSON response has invalid "url": ${url || '(empty)'}`);
  }
  if (!token) {
    throw new Error('rsibox jupyter JSON response is missing "token".');
  }

  let derivedHost = '';
  try {
    derivedHost = new URL(url).host;
  } catch {
    derivedHost = '';
  }

  const wsUrl = typeof rec.ws_url === 'string' && rec.ws_url.trim()
    ? rec.ws_url.trim()
    : url.replace(/^http/i, 'ws');
  const tunnelHost = typeof rec.tunnel_host === 'string' && rec.tunnel_host.trim()
    ? rec.tunnel_host.trim()
    : derivedHost;
  const port = typeof rec.port === 'number' && Number.isFinite(rec.port) && rec.port > 0
    ? Math.floor(rec.port)
    : 8888;
  const region = typeof rec.region === 'string' && rec.region.trim()
    ? rec.region.trim()
    : undefined;
  const workspace = typeof rec.workspace === 'string' && rec.workspace.trim()
    ? rec.workspace.trim()
    : '/root/workspace';
  const created = Boolean(rec.created);

  return {
    boxId,
    url,
    wsUrl,
    token,
    tunnelHost,
    port,
    ...(region !== undefined ? { region } : {}),
    workspace,
    created,
  };
}

export function buildCodeArgs(boxId: string): string[] {
  return ['code', boxId, '--no-browser', '--accept-server-license-terms'];
}

export function buildPackageSetArgs(boxId: string, pkgSet: PackageSetName): string[] {
  return ['box', 'package-set', boxId, pkgSet];
}

export function buildUploadArgs(boxId: string, localPath: string, remotePath: string): string[] {
  return ['box', 'upload', boxId, localPath, remotePath];
}

export function buildDownloadArgs(boxId: string, remotePath: string, localPath: string): string[] {
  return ['box', 'download', boxId, remotePath, localPath];
}

export function buildExecArgs(boxId: string, command: string): string[] {
  return ['box', 'exec', boxId, '--', 'sh', '-lc', command];
}

export function classifyCliError(
  errorCode: string | number | null | undefined,
  stderr: string,
  stdout: string = '',
): CliErrorKind {
  if (errorCode === 'ENOENT') {
    return 'NOT_INSTALLED';
  }
  const combined = `${stderr}\n${stdout}`.toLowerCase();
  if (
    combined.includes('run rsibox login') ||
    combined.includes('set rsibox_api_key') ||
    combined.includes('invalid rsi box session') ||
    combined.includes('no rsi box session') ||
    combined.includes('unauthorized') ||
    combined.includes('http 401') ||
    combined.includes('authentication required') ||
    combined.includes('not logged in')
  ) {
    return 'NOT_AUTHENTICATED';
  }
  return 'CLI_ERROR';
}

export function buildRemoteTunnelUriString(tunnelName: string, workspacePath: string = '/root/workspace'): string {
  const normalized = workspacePath.startsWith('/') ? workspacePath : `/${workspacePath}`;
  return `vscode-remote://tunnel+${tunnelName}${normalized}`;
}
