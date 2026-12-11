import type { CreateBoxInput } from './parsers';

/**
 * Messages the Control Center webview may send to the extension host.
 *
 * Webview content is less trusted than the extension host: anything posted from it is
 * `unknown` until {@link parseWebviewMessage} has validated its shape.
 */
export type WebviewToExtensionMessage =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'login' }
  | { type: 'openPortal' }
  | { type: 'switchProject' }
  | { type: 'copyText'; text: string; label?: string }
  | { type: 'openSettings' }
  | { type: 'showOutput' }
  | { type: 'createBox'; payload: CreateBoxInput }
  | { type: 'openDesktop'; boxId: string }
  | { type: 'openWeb'; boxId: string }
  | { type: 'connectJupyter'; boxId: string }
  | { type: 'moreActions'; boxId: string };

const MAX_BOX_ID_LEN = 128;
const MAX_COPY_TEXT_LEN = 4096;
const MAX_LABEL_LEN = 64;
const MAX_NAME_LEN = 1024;
// Shape validation only: semantic limits (quota, offered sizes) are enforced by the API.
const MAX_RESOURCE = 1_000_000;
const ACCELERATOR_RE = /^[a-z0-9][a-z0-9._=-]{0,63}$/i;
const LIFE_RE = /^(?:\d{1,6}[smhd])+$/;
const REGION_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;

type Rec = Record<string, unknown>;

const isRecord = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const isBoundedString = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

const isPositiveInt = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= max;

const isPositiveFinite = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= max;

/** Validates a `createBox` payload; returns `undefined` if any field is malformed. */
export function parseCreateBoxInput(raw: unknown): CreateBoxInput | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const out: CreateBoxInput = {};
  const { name, cores, memoryGiB, diskGiB, accelerator, acceleratorCount, life, region, network } = raw;

  if (name !== undefined) {
    if (typeof name !== 'string' || name.length > MAX_NAME_LEN) return undefined;
    if (name.trim()) out.name = name.trim();
  }
  if (cores !== undefined) {
    if (!isPositiveInt(cores, MAX_RESOURCE)) return undefined;
    out.cores = cores;
  }
  if (memoryGiB !== undefined) {
    if (!isPositiveFinite(memoryGiB, MAX_RESOURCE)) return undefined;
    out.memoryGiB = memoryGiB;
  }
  if (diskGiB !== undefined) {
    if (!isPositiveFinite(diskGiB, MAX_RESOURCE)) return undefined;
    out.diskGiB = diskGiB;
  }
  if (accelerator !== undefined) {
    if (typeof accelerator !== 'string' || !ACCELERATOR_RE.test(accelerator)) return undefined;
    out.accelerator = accelerator;
  }
  if (acceleratorCount !== undefined) {
    if (!isPositiveInt(acceleratorCount, 1024)) return undefined;
    out.acceleratorCount = acceleratorCount;
  }
  if (life !== undefined) {
    if (typeof life !== 'string' || !LIFE_RE.test(life)) return undefined;
    out.life = life;
  }
  if (region !== undefined) {
    if (typeof region !== 'string' || !REGION_RE.test(region)) return undefined;
    out.region = region;
  }
  if (network !== undefined) {
    if (network !== 'gateway' && network !== 'none') return undefined;
    out.network = network;
  }
  return out;
}

/**
 * Validates an untrusted message received from the Control Center webview.
 * Returns `undefined` for anything that is not exactly one of the known shapes.
 */
export function parseWebviewMessage(raw: unknown): WebviewToExtensionMessage | undefined {
  if (!isRecord(raw) || typeof raw.type !== 'string') {
    return undefined;
  }
  switch (raw.type) {
    case 'ready':
    case 'refresh':
    case 'login':
    case 'openPortal':
    case 'switchProject':
    case 'openSettings':
    case 'showOutput':
      return { type: raw.type };
    case 'copyText': {
      if (!isBoundedString(raw.text, MAX_COPY_TEXT_LEN)) return undefined;
      if (raw.label === undefined) return { type: 'copyText', text: raw.text };
      if (!isBoundedString(raw.label, MAX_LABEL_LEN)) return undefined;
      return { type: 'copyText', text: raw.text, label: raw.label };
    }
    case 'createBox': {
      const payload = parseCreateBoxInput(raw.payload);
      return payload ? { type: 'createBox', payload } : undefined;
    }
    case 'openDesktop':
    case 'openWeb':
    case 'connectJupyter':
    case 'moreActions':
      return isBoundedString(raw.boxId, MAX_BOX_ID_LEN) ? { type: raw.type, boxId: raw.boxId } : undefined;
    default:
      return undefined;
  }
}

/**
 * HTML-escapes text for interpolation into element content *and* quoted attribute values.
 *
 * This function is also serialised verbatim into the webview script (see
 * `buildControlCenterHtml`), so it must stay self-contained: no references to
 * module-level identifiers or imports.
 */
export function escapeHtml(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? '' : String(value);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
