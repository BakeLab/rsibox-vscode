import { createHash } from 'node:crypto';
import * as path from 'node:path';
import {
  RsiboxAPIError,
  type CreateSandboxRequest,
  type MeResponse,
  type ProjectListResponse,
  type ProjectOffersResponse,
  type SandboxLifecycleEventsResponse,
  type SandboxListResponse,
  type SandboxResponse,
} from '@rsibox/sdk';
import {
  CODE_READY_PREFIX,
  DEFAULT_JUPYTER_WORKSPACE,
  JUPYTER_READY_PREFIX,
} from './guestScripts';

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
  tlsPort?: number;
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
  network: string; // 'gateway' | 'none' today; kept open for forward compatibility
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

export interface CodeTunnelStatus {
  name: string;
  tunnel: string;
  has_editor_link?: boolean | null;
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

export interface JupyterStartOptions extends Omit<CreateBoxInput, 'network'> {
  memory?: string;
  disk?: string;
  port?: number;
  workspace?: string;
  allowCidrs?: string[];
  noInstall?: boolean;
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

export type RsiboxErrorKind = 'NOT_AUTHENTICATED' | 'CANCELLED' | 'API_ERROR';

export interface TtlInfo {
  text: string;
  remainingMs: number | null;
  totalMs: number | null;
  pct: number | null;
  urgency: 'normal' | 'warn' | 'critical' | 'expired' | 'none';
}

export type CreateSandboxPayload = CreateSandboxRequest & { region?: string };

// Single source of truth for box-state classification; the Control Center webview
// script receives these lists verbatim so its filtering matches the extension host.
export const ACTIVE_BOX_STATES: readonly string[] = [
  'running',
  'starting',
  'creating',
  'scheduled',
  'queued',
  'requested',
  'powering_off',
];
export const TERMINAL_BOX_STATES: readonly string[] = [
  'terminated',
  'failed',
  'stopped',
  'powered_off',
  'terminating',
];
const ACTIVE_STATES = new Set(ACTIVE_BOX_STATES);
const PENDING_STATES = new Set(['requested', 'queued', 'scheduled', 'creating', 'starting']);
const TERMINAL_STATES = new Set(TERMINAL_BOX_STATES);

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const JUPYTER_TOKEN_RE = /^[0-9a-f]{64}$/;
const CODE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const TUNNEL_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const VSCODE_TUNNEL_URL_RE = /https:\/\/vscode\.dev\/tunnel\/([a-zA-Z0-9_-]{1,64})(\/[^\s]*)?/;
const CODE_LOG_PREFIX_RE = /^\[[^\]]+\]\s+(info|debug|trace|warn|error)\s+(.*)$/;
const ACCELERATOR_CLASSES = new Set(['cuda', 'rocm', 'xpu', 'mps']);
const INGRESS_TLS_PORT = 443;

const trimStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

const posNum = (n?: number): number | null =>
  n !== undefined && Number.isFinite(n) && n > 0 ? n : null;

/** Positive integer after flooring (0.5 vCPUs must not become `vcpus: 0`). */
const posInt = (n?: number): number | null => {
  const v = posNum(n);
  return v !== null && v >= 1 ? Math.floor(v) : null;
};

const gibToMb = (gib?: number): number | null => {
  const v = posNum(gib);
  return v !== null ? Math.round(v * 1024) : null;
};

export function isValidProjectSlug(slug: string): boolean {
  return PROJECT_SLUG_RE.test(slug);
}

export function isActiveBoxState(state: string): boolean {
  return ACTIVE_STATES.has(state);
}

export function isPendingBoxState(state: string): boolean {
  return PENDING_STATES.has(state);
}

export function isTerminalBoxState(state: string): boolean {
  return TERMINAL_STATES.has(state);
}

/**
 * API JSON as it may actually arrive. The SDK casts response bodies (`res.json() as T`)
 * without runtime validation, so the mappers below — the normalisation boundary between
 * the wire and the rest of the extension — treat every field as possibly missing or null.
 */
export type Wire<T> = T extends (infer U)[]
  ? Wire<U>[] | null | undefined
  : T extends object
    ? { [K in keyof T]?: Wire<T[K]> | null } | null | undefined
    : T | null | undefined;

const finiteNum = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null;

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? (v as unknown[]).filter((s): s is string => typeof s === 'string' && s !== '') : [];

export function mapProjectList(res: Wire<ProjectListResponse>): RsiboxProject[] {
  const projects: RsiboxProject[] = [];
  for (const item of res?.items ?? []) {
    if (!item?.slug) {
      continue;
    }
    projects.push({
      id: item.id || item.slug,
      slug: item.slug,
      name: trimStr(item.name) ?? item.slug,
      createdAt: finiteNum(item.created_at) ?? 0,
    });
  }
  return projects;
}

export function mapProjectOffers(res: Wire<ProjectOffersResponse>): RsiboxProjectOffers {
  const gpus = res?.gpus;
  const limits = res?.limits;
  const perGpu = gpus?.per_gpu_limits;
  return {
    project: res?.project ?? '',
    gpus: {
      models: strList(gpus?.models),
      classes: strList(gpus?.classes),
      offered: strList(gpus?.offered),
      perGpuLimits: Array.isArray(perGpu)
        ? perGpu.map((e) => ({
            vcpus: finiteNum(e?.vcpus) ?? 0,
            memoryMb: finiteNum(e?.memory_mb) ?? 0,
            diskMb: finiteNum(e?.disk_mb) ?? 0,
          }))
        : [],
    },
    limits: {
      maxSandboxes: finiteNum(limits?.max_sandboxes) ?? 0,
      maxAccelerators: finiteNum(limits?.max_accelerators),
      maxVcpus: finiteNum(limits?.max_vcpus),
      maxMemoryMb: finiteNum(limits?.max_memory_mb),
      maxLifeSeconds: finiteNum(limits?.max_life_seconds),
    },
  };
}

export function mapSandbox(sbx: NonNullable<Wire<SandboxResponse>>): RsiboxBox {
  const spec = sbx.spec;
  const cpu = spec?.cpu;
  const accRaw = spec?.accelerator;

  let accelerator: RsiboxAccelerator | null = null;
  if (accRaw && (accRaw.model || accRaw.class)) {
    const count = finiteNum(accRaw.count);
    accelerator = {
      ...(accRaw.model ? { model: accRaw.model } : {}),
      ...(accRaw.class ? { class: accRaw.class } : {}),
      count: count !== null && count > 0 ? count : 1,
    };
  }

  const allowedHostsRaw = sbx.allowed_hosts ?? spec?.allowed_hosts;
  const allowedHosts = Array.isArray(allowedHostsRaw)
    ? allowedHostsRaw.filter((h): h is string => typeof h === 'string')
    : null;

  const region = trimStr(sbx.region);
  const tunnels = Array.isArray(sbx.tunnels)
    ? sbx.tunnels.flatMap((t): RsiboxTunnel[] => {
        if (!t) {
          return [];
        }
        const host = trimStr(t.host);
        const port = finiteNum(t.port) ?? undefined;
        const tlsPort = finiteNum(t.tls_port) ?? undefined;
        return host !== undefined || port !== undefined
          ? [
              {
                ...(host ? { host } : {}),
                ...(port !== undefined ? { port } : {}),
                ...(tlsPort !== undefined ? { tlsPort } : {}),
              },
            ]
          : [];
      })
    : undefined;

  return {
    id: sbx.id ?? '',
    name: sbx.name ?? '',
    state: sbx.state ?? 'unknown',
    stateReason: sbx.state_reason ?? null,
    stateReasonCode: sbx.state_reason_code ?? null,
    projectId: sbx.project_id ?? '',
    ...(region ? { region } : {}),
    ...(tunnels ? { tunnels } : {}),
    network: sbx.network ?? spec?.network ?? 'unknown',
    allowedHosts,
    runtime: spec?.runtime ?? 'unknown',
    vcpus: finiteNum(cpu?.vcpus),
    memoryMb: finiteNum(cpu?.memory_mb),
    diskMb: finiteNum(spec?.disk_mb),
    accelerator,
    life: spec?.life || null,
    expiresMs: finiteNum(spec?.expires_ms),
    createdMs: finiteNum(sbx.created_ms) ?? 0,
    stateChangedMs: finiteNum(sbx.state_changed_ms) ?? 0,
    terminatedMs: finiteNum(sbx.terminated_ms),
  };
}

export function mapSandboxList(res: Wire<SandboxListResponse>): RsiboxBox[] {
  const boxes = (res?.items ?? []).flatMap((item) => (item?.id ? [mapSandbox(item)] : []));

  // Sort active boxes first (running before pending), then newest first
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

export function mapLifecycleEvents(
  res: Wire<SandboxLifecycleEventsResponse>,
): RsiboxLifecycleEventsResult {
  const items: RsiboxLifecycleEvent[] = (res?.items ?? []).map((e) => ({
    seq: finiteNum(e?.seq) ?? 0,
    state: typeof e?.state === 'string' ? e.state : '',
    tsMs: finiteNum(e?.ts_ms) ?? 0,
    nodeId: null,
    reason: typeof e?.reason === 'string' ? e.reason : null,
    reasonCode: typeof e?.reason_code === 'string' ? e.reason_code : null,
  }));
  return {
    items,
    truncated: res?.truncated === true,
  };
}

/** Display label for the signed-in principal (user email, else organisation name). */
export function accountLabelFromMe(me: Wire<MeResponse>): string | undefined {
  return me?.user?.email || me?.organization?.name || undefined;
}

export function parseSizeToMb(spec: string | undefined): number | null {
  if (!spec) {
    return null;
  }
  const trimmed = spec.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(mib|gib|tib|mb|gb|tb|m|g|t)?$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const value = Number.parseFloat(match[1] ?? '');
  if (!Number.isFinite(value) || value <= 0) {
    return null;
  }
  const unit = (match[2] ?? 'mib').toLowerCase();
  let mb: number;
  switch (unit) {
    case 'mib':
    case 'm':
      mb = value;
      break;
    case 'gib':
    case 'g':
      mb = value * 1024;
      break;
    case 'tib':
    case 't':
      mb = value * 1024 * 1024;
      break;
    case 'mb':
      mb = (value * 1_000_000) / (1024 * 1024);
      break;
    case 'gb':
      mb = (value * 1_000_000_000) / (1024 * 1024);
      break;
    case 'tb':
      mb = (value * 1_000_000_000_000) / (1024 * 1024);
      break;
    default:
      return null;
  }
  return Math.max(1, Math.round(mb));
}

export function parseAcceleratorSpec(
  spec: string | undefined,
  explicitCount?: number,
): { model?: string; class?: 'cuda' | 'rocm' | 'xpu' | 'mps'; count: number } | undefined {
  const trimmed = spec?.trim();
  if (!trimmed) {
    return undefined;
  }
  let target = trimmed;
  let count = posInt(explicitCount) ?? 1;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0) {
    const rawCount = trimmed.slice(colonIdx + 1).trim();
    const parsedCount = Number.parseInt(rawCount, 10);
    if (!Number.isInteger(parsedCount) || parsedCount < 1 || String(parsedCount) !== rawCount) {
      throw new Error(`Invalid accelerator count in "${trimmed}".`);
    }
    target = trimmed.slice(0, colonIdx).trim();
    count = parsedCount;
  }
  if (!target) {
    throw new Error(`Invalid accelerator specification "${trimmed}".`);
  }
  if (target.toLowerCase().startsWith('class=')) {
    const cls = target.slice('class='.length).trim().toLowerCase();
    if (!ACCELERATOR_CLASSES.has(cls)) {
      throw new Error(`Unsupported accelerator class "${cls}".`);
    }
    return { class: cls as 'cuda' | 'rocm' | 'xpu' | 'mps', count };
  }
  return { model: target.toLowerCase(), count };
}

export function buildCreateSandboxRequest(input: CreateBoxInput): CreateSandboxPayload {
  const cpu: NonNullable<CreateSandboxRequest['spec']>['cpu'] = {};
  const vcpus = posInt(input.cores);
  if (vcpus !== null) {
    cpu.vcpus = vcpus;
  }
  const memoryMb = gibToMb(input.memoryGiB);
  if (memoryMb !== null) {
    cpu.memory_mb = memoryMb;
  }
  const diskMb = gibToMb(input.diskGiB);

  const accelerator = parseAcceleratorSpec(input.accelerator, input.acceleratorCount);
  const spec: NonNullable<CreateSandboxRequest['spec']> = {
    runtime: 'sandbox-vm',
    ...(Object.keys(cpu).length > 0 ? { cpu } : {}),
    ...(diskMb !== null ? { disk_mb: diskMb } : {}),
    ...(accelerator ? { accelerator } : {}),
    ...(input.life?.trim() ? { life: input.life.trim() } : {}),
    ...(input.network ? { network: input.network } : {}),
  };

  const payload: CreateSandboxPayload = {
    ...(input.name?.trim() ? { name: input.name.trim() } : {}),
    ...(input.region?.trim() ? { region: input.region.trim() } : {}),
    spec,
  };
  return payload;
}

export function buildJupyterCreateSandboxRequest(
  opts: JupyterStartOptions | undefined,
  port: number,
): CreateSandboxPayload {
  const accelerator = parseAcceleratorSpec(opts?.accelerator, opts?.acceleratorCount);
  if (accelerator?.class === 'mps') {
    throw new Error('Jupyter requires a Linux sandbox; class=mps is unsupported.');
  }

  const cores = posInt(opts?.cores) ?? 2;
  const memoryMb = parseSizeToMb(opts?.memory) ?? gibToMb(opts?.memoryGiB) ?? 4096;
  const diskMb = parseSizeToMb(opts?.disk) ?? gibToMb(opts?.diskGiB) ?? 51200;
  const allowCidrs =
    opts?.allowCidrs && opts.allowCidrs.length > 0 ? opts.allowCidrs : ['0.0.0.0/0'];

  return {
    name: opts?.name?.trim() || 'jupyter',
    ...(opts?.region?.trim() ? { region: opts.region.trim() } : {}),
    spec: {
      runtime: 'sandbox-vm',
      network: 'gateway',
      cpu: {
        vcpus: cores,
        memory_mb: memoryMb,
      },
      disk_mb: diskMb,
      life: opts?.life?.trim() || '24h',
      ...(accelerator ? { accelerator } : {}),
      ingress: {
        ports: [port],
        allow_cidrs: allowCidrs,
      },
    },
  };
}

export function validateJupyterPort(port: number | undefined): number {
  const resolved = port ?? 8888;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > 65535) {
    throw new Error(`Jupyter port must be an integer between 1 and 65535 (got ${resolved}).`);
  }
  return resolved;
}

export function validateJupyterWorkspace(raw: string | undefined): string {
  const value = raw?.trim() || DEFAULT_JUPYTER_WORKSPACE;
  if (/[\\\0\r\n]/.test(value)) {
    throw new Error('Jupyter workspace must be a clean absolute POSIX path.');
  }
  const cleaned = path.posix.normalize(value);
  if (!cleaned.startsWith('/')) {
    throw new Error(`Jupyter workspace must be an absolute POSIX path (got "${value}").`);
  }
  return cleaned;
}

export function validateTunnelHost(host: string): boolean {
  return Boolean(host) && host.length <= 253 && TUNNEL_HOST_RE.test(host);
}

export function buildJupyterEndpointUrls(tunnel: {
  host: string;
  tls_port?: number;
}): { url: string; wsUrl: string } {
  if (!validateTunnelHost(tunnel.host)) {
    throw new Error(`Invalid tunnel host "${tunnel.host}".`);
  }
  const authority =
    tunnel.tls_port !== undefined && tunnel.tls_port > 0 && tunnel.tls_port !== INGRESS_TLS_PORT
      ? `${tunnel.host}:${tunnel.tls_port}`
      : tunnel.host;
  return {
    url: `https://${authority}`,
    wsUrl: `wss://${authority}`,
  };
}

export function parseJupyterReadyOutput(raw: string): { token: string; reused: boolean } {
  let result: { token: string; reused: boolean } | null = null;
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length > 64 * 1024) {
      throw new Error('Jupyter setup output line is too long.');
    }
    if (!line.startsWith(JUPYTER_READY_PREFIX)) {
      continue;
    }
    const body = line.slice(JUPYTER_READY_PREFIX.length);
    let parsed: { token?: unknown; reused?: unknown };
    try {
      parsed = JSON.parse(body) as { token?: unknown; reused?: unknown };
    } catch {
      throw new Error('Invalid Jupyter readiness JSON response.');
    }
    if (typeof parsed.token !== 'string' || !JUPYTER_TOKEN_RE.test(parsed.token)) {
      throw new Error('Invalid Jupyter authentication token in readiness response.');
    }
    result = { token: parsed.token, reused: Boolean(parsed.reused) };
  }
  if (!result) {
    throw new Error('Jupyter server did not report readiness.');
  }
  return result;
}

export function isCodeTunnelReady(tunnel: CodeTunnelStatus | null | undefined): boolean {
  return (
    tunnel !== null &&
    tunnel !== undefined &&
    tunnel.tunnel === 'Connected' &&
    tunnel.has_editor_link !== false &&
    typeof tunnel.name === 'string' &&
    CODE_NAME_RE.test(tunnel.name)
  );
}

export function parseCodePrepareOutput(raw: string): {
  licenseAccepted: boolean;
  tunnel: CodeTunnelStatus | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('VS Code preparation returned empty output.');
  }
  let parsed: unknown;
  try {
    const start = trimmed.startsWith('{') ? 0 : trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    parsed = JSON.parse(start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed) as unknown;
  } catch {
    throw new Error('Invalid VS Code preparation response.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid VS Code preparation response.');
  }
  const rec = parsed as Record<string, unknown>;
  const tunnelRec =
    typeof rec.tunnel === 'object' && rec.tunnel !== null && !Array.isArray(rec.tunnel)
      ? (rec.tunnel as Record<string, unknown>)
      : null;

  const tunnel: CodeTunnelStatus | null = tunnelRec
    ? {
        name: typeof tunnelRec.name === 'string' ? tunnelRec.name : '',
        tunnel: typeof tunnelRec.tunnel === 'string' ? tunnelRec.tunnel : '',
        has_editor_link:
          typeof tunnelRec.has_editor_link === 'boolean' ? tunnelRec.has_editor_link : null,
      }
    : null;

  return {
    licenseAccepted: Boolean(rec.license_accepted),
    tunnel,
  };
}

export function parseCodeReadyLine(line: string): CodeTunnelStatus | null {
  const clean = line.replace(/\r$/, '');
  if (!clean.startsWith(CODE_READY_PREFIX)) {
    return null;
  }
  const body = clean.slice(CODE_READY_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    throw new Error('Invalid VS Code tunnel readiness response.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid VS Code tunnel readiness response.');
  }
  const rec = parsed as Record<string, unknown>;
  const status: CodeTunnelStatus = {
    name: typeof rec.name === 'string' ? rec.name : '',
    tunnel: typeof rec.tunnel === 'string' ? rec.tunnel : '',
    has_editor_link: typeof rec.has_editor_link === 'boolean' ? rec.has_editor_link : null,
  };
  if (!isCodeTunnelReady(status)) {
    throw new Error('Invalid VS Code tunnel readiness response.');
  }
  return status;
}

export function buildCodeEditorLink(
  tunnelName: string,
  remoteFolder: string = DEFAULT_JUPYTER_WORKSPACE,
): CodeTunnelLink {
  if (!CODE_NAME_RE.test(tunnelName)) {
    throw new Error(`Invalid VS Code tunnel name "${tunnelName}".`);
  }
  const normalizedFolder = remoteFolder.startsWith('/') ? remoteFolder : `/${remoteFolder}`;
  return {
    url: `https://vscode.dev/tunnel/${tunnelName}${normalizedFolder}`,
    tunnelName,
    remoteFolder: normalizedFolder,
  };
}

export function computeCodeTunnelName(
  baseUrl: string,
  project: string | undefined,
  boxId: string,
): string {
  const digest = createHash('sha256')
    .update(`${baseUrl}\0${project ?? ''}\0${boxId}`)
    .digest('hex');
  return `rsi-${digest.slice(0, 16)}`;
}

export function stripCodeLogPrefix(line: string): { level?: string; text: string } {
  const match = CODE_LOG_PREFIX_RE.exec(line);
  if (match) {
    return { level: match[1] ?? '', text: match[2] ?? '' };
  }
  return { text: line };
}

export function isCodeBannerLine(line: string): boolean {
  if (
    line === '' ||
    line === '*' ||
    line === '* Visual Studio Code Server' ||
    line === '* By using the software, you agree to'
  ) {
    return true;
  }
  const prefixes = [
    '* the Visual Studio Code Server License Terms (https://aka.ms/vscode-server-license)',
    '* the Microsoft Privacy Statement (https://privacy.microsoft.com/',
    'Using GitHub for authentication, run ',
    'Visual Studio Code Tunnel v',
    '➜ Tunnel:',
    '➜ Open: https://vscode.dev/tunnel/',
    'Open this link in your browser https://vscode.dev/tunnel/',
  ];
  return prefixes.some((prefix) => line.startsWith(prefix));
}

export function parseCodeEditorUrl(stdout: string): CodeTunnelLink | null {
  const match = VSCODE_TUNNEL_URL_RE.exec(stdout);
  if (!match) {
    return null;
  }
  const tunnelName = match[1] ?? '';
  const remoteFolder = match[2] || DEFAULT_JUPYTER_WORKSPACE;
  return {
    url: match[0],
    tunnelName,
    remoteFolder,
  };
}

// Matches VS Code Remote Tunnel & device authorization prompts:
// 1. Formatted prompt: "Open https://github.com/login/device\nEnter code: ABCD-1234"
// 2. Raw VS Code tunnel output: "To grant access to the server, please log into https://github.com/login/device and use code ABCD-1234"
// 3. Single-line device auth prompt: "Open https://rsibox.ai/device and enter code ABCD-1234"
const DEVICE_AUTH_PATTERNS: RegExp[] = [
  /Open\s+(https:\/\/\S+)[\r\n]+\s*Enter code:\s*([A-Z0-9-]+)/i,
  /log into\s+(https:\/\/\S+)\s+and use code\s+([A-Z0-9-]+)/i,
  /Open\s+(https:\/\/\S+)\s+and enter code\s+([A-Z0-9-]+)/i,
];

export function parseDeviceAuthPrompt(text: string): DeviceAuthPrompt | null {
  for (const pattern of DEVICE_AUTH_PATTERNS) {
    const [, uri, code] = pattern.exec(text) ?? [];
    if (uri && code) {
      return {
        verificationUri: uri.replace(/[.,;)]+$/, ''),
        userCode: code.toUpperCase(),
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
    const value = Number.parseInt(match[1] ?? '', 10);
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
  const pct =
    totalMs !== null && totalMs > 0 ? Math.max(0, Math.min(100, (remainingMs / totalMs) * 100)) : null;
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
  return Boolean(box.tunnels?.some((t) => t.port === port));
}

export function redactSecrets(text: string): string {
  return text
    .replace(/([?&]token=)[^&\s"']+/gi, '$1<redacted>')
    .replace(/("token"\s*:\s*")[^"]+(")/gi, '$1<redacted>$2')
    .replace(/(Authorization:\s*(?:token|Bearer)\s+)\S+/gi, '$1<redacted>');
}

export function isBoxCodeCompatible(box: RsiboxBox): { ok: boolean; reason?: string } {
  if (isTerminalBoxState(box.state)) {
    return { ok: false, reason: `Box is ${box.state}; VS Code requires an active Box.` };
  }
  if (box.runtime && box.runtime !== 'sandbox-vm') {
    return { ok: false, reason: `VS Code requires a Linux sandbox-vm Box (got ${box.runtime}).` };
  }
  if (box.network !== 'gateway') {
    return { ok: false, reason: 'VS Code requires gateway networking.' };
  }
  if (box.allowedHosts && box.allowedHosts.length > 0 && !box.allowedHosts.includes('*')) {
    return { ok: false, reason: 'VS Code requires unrestricted gateway networking.' };
  }
  return { ok: true };
}

export function classifySdkError(err: unknown, aborted = false): RsiboxErrorKind {
  if (aborted) {
    return 'CANCELLED';
  }
  if (err instanceof RsiboxAPIError) {
    if (err.status === 401) {
      return 'NOT_AUTHENTICATED';
    }
    return 'API_ERROR';
  }
  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return 'CANCELLED';
    }
    const lower = err.message.toLowerCase();
    if (
      lower.includes('no rsibox credentials') ||
      lower.includes('invalid rsibox session') ||
      lower.includes('invalid rsibox api key') ||
      lower.includes('invalid rsibox_api_key') ||
      lower.includes('rsibox apikey is required') ||
      lower.includes('run rsibox login') ||
      lower.includes('unauthorized') ||
      lower.includes('http 401')
    ) {
      return 'NOT_AUTHENTICATED';
    }
  }
  return 'API_ERROR';
}

export function buildRemoteTunnelUriString(
  tunnelName: string,
  workspacePath: string = DEFAULT_JUPYTER_WORKSPACE,
): string {
  const normalized = workspacePath.startsWith('/') ? workspacePath : `/${workspacePath}`;
  return `vscode-remote://tunnel+${tunnelName}${normalized}`;
}
