import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import {
  ACTIVE_BOX_STATES,
  TERMINAL_BOX_STATES,
  type RsiboxBox,
  type RsiboxProject,
  type RsiboxProjectOffers,
} from './parsers';
import { escapeHtml, parseWebviewMessage, type WebviewToExtensionMessage } from './webviewProtocol';

export type { WebviewToExtensionMessage };

export type ControlCenterStatus =
  | 'loading'
  | 'ready'
  | 'not_authenticated'
  | 'error';

export interface ControlCenterState {
  status: ControlCenterStatus;
  errorMessage?: string;
  accountLabel?: string;
  currentProject: string;
  projects: RsiboxProject[];
  offers: RsiboxProjectOffers | null;
  boxes: RsiboxBox[];
  refreshing: boolean;
  creating: boolean;
  createProgress: string;
  connectingBoxId: string | null;
  startingJupyterBoxIds: string[];
  lastUpdatedMs: number | null;
}

export interface ControlCenterCallbacks {
  onMessage: (message: WebviewToExtensionMessage) => void;
  onVisibilityChanged: (visible: boolean) => void;
  log?: (line: string) => void;
}

const RSIBOX_MARK_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="18" height="18" aria-hidden="true"><mask id="rsibox-m" maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="120"><path d="M53.9 11.5Q60 8 66.1 11.5L99 30.5Q105 34 105 41L105 79Q105 86 99 89.5L66.1 108.5Q60 112 53.9 108.5L21 89.5Q15 86 15 79L15 41Q15 34 21 30.5Z" fill="#fff"/><path d="M60 60L15 34" stroke="#000" stroke-width="3" stroke-linecap="round"/><path d="M60 60L105 34" stroke="#000" stroke-width="3" stroke-linecap="round"/><path d="M60 60L60 112" stroke="#000" stroke-width="3" stroke-linecap="round"/><path d="M30 62.2Q30 60 31.9 61.1L43.1 67.6Q45 68.7 45 70.9L45 83.8Q45 86 43.1 84.9L31.9 78.4Q30 77.3 30 75.1ZM75 70.9Q75 68.7 76.9 67.6L88.1 61.1Q90 60 90 62.2L90 75.1Q90 77.3 88.1 78.4L76.9 84.9Q75 86 75 83.8ZM46.9 35.1Q45 34 46.9 32.9L58.1 26.4Q60 25.3 61.9 26.4L73.1 32.9Q75 34 73.1 35.1L61.9 41.6Q60 42.7 58.1 41.6Z" fill="#000"/><path d="M52.7 34.6Q51.6 34 52.7 33.4L58.9 29.8Q60 29.1 61.1 29.8L67.3 33.4Q68.4 34 67.3 34.6L61.1 38.2Q60 38.9 58.9 38.2Z" fill="#fff"/></mask><rect width="120" height="120" fill="currentColor" mask="url(#rsibox-m)"/></svg>`;

export class RsiboxControlCenterProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'rsibox.controlCenter';

  private view: vscode.WebviewView | undefined;
  private webviewReady = false;
  private pendingOpenCreatePanel = false;
  private state: ControlCenterState;
  private readonly callbacks: ControlCenterCallbacks;

  constructor(initialState: ControlCenterState, callbacks: ControlCenterCallbacks) {
    this.state = initialState;
    this.callbacks = callbacks;
  }

  get isVisible(): boolean {
    return this.view?.visible ?? false;
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
  ): void {
    this.view = webviewView;
    this.webviewReady = false;
    webviewView.webview.options = {
      enableScripts: true,
      // The view loads no local files; deny all local resource access.
      localResourceRoots: [],
    };

    webviewView.webview.html = buildControlCenterHtml(
      randomBytes(16).toString('hex'),
      webviewView.webview.cspSource,
    );

    webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      const msg = parseWebviewMessage(raw);
      if (!msg) {
        this.callbacks.log?.('[warn] Ignoring malformed message from Control Center webview.');
        return;
      }
      if (msg.type === 'ready') {
        this.webviewReady = true;
        this.postState();
        this.postVisibility(webviewView.visible);
        if (this.pendingOpenCreatePanel) {
          this.pendingOpenCreatePanel = false;
          void webviewView.webview.postMessage({ type: 'openCreatePanel' });
        }
      }
      this.callbacks.onMessage(msg);
    });

    webviewView.onDidChangeVisibility(() => {
      this.callbacks.onVisibilityChanged(webviewView.visible);
      this.postVisibility(webviewView.visible);
      if (webviewView.visible) {
        this.postState();
      }
    });

    webviewView.onDidDispose(() => {
      this.view = undefined;
      this.webviewReady = false;
      this.callbacks.onVisibilityChanged(false);
    });
  }

  setState(next: ControlCenterState): void {
    this.state = next;
    this.postState();
  }

  openCreatePanel(): void {
    if (this.view) {
      this.view.show(true);
      if (this.webviewReady) {
        void this.view.webview.postMessage({ type: 'openCreatePanel' });
        return;
      }
    }
    this.pendingOpenCreatePanel = true;
  }

  closeCreatePanel(): void {
    this.pendingOpenCreatePanel = false;
    if (this.view && this.webviewReady) {
      void this.view.webview.postMessage({ type: 'closeCreatePanel' });
    }
  }

  private postState(): void {
    if (!this.view || !this.webviewReady) {
      return;
    }
    void this.view.webview.postMessage({ type: 'state', state: this.state });
  }

  private postVisibility(visible: boolean): void {
    if (!this.view || !this.webviewReady) {
      return;
    }
    void this.view.webview.postMessage({ type: 'visibility', visible });
  }
}

/**
 * Builds the Control Center webview document.
 *
 * Security invariants (covered by test/controlCenterView.test.ts):
 * - strict CSP: `default-src 'none'`, nonce-only scripts and styles, no inline
 *   `style=` attributes or `on*=` handlers (both are blocked by that CSP);
 * - every dynamic value rendered via `innerHTML` goes through `esc()` (= {@link escapeHtml});
 * - no credentials are ever part of the state posted to the webview.
 */
export function buildControlCenterHtml(nonce: string, cspSource: string): string {
  const csp = [
    `default-src 'none'`,
    `img-src ${cspSource} data:`,
    `style-src 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>RSIBox Control Center</title>
<style nonce="${nonce}">
  :root,
  body.vscode-light,
  body.vscode-high-contrast-light {
    color-scheme: light dark;
    --radius: 6px;
    --radius-sm: 4px;
    --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.22));
    --card-bg: var(--vscode-editor-background, rgba(128, 128, 128, 0.06));
    --muted: var(--vscode-descriptionForeground);
    --surface-subtle: color-mix(in srgb, var(--vscode-foreground) 4%, transparent);
    --surface-hover: var(--vscode-toolbar-hoverBackground, color-mix(in srgb, var(--vscode-foreground) 9%, transparent));
    --border-strong: color-mix(in srgb, var(--vscode-foreground) 22%, var(--border));

    /* RSIBox restrained semantic accents — Light theme defaults */
    --rsibox-matcha: #5D6B2C;
    --rsibox-matcha-cta: #5D6B2C;
    --rsibox-matcha-cta-hover: #4C5824;
    --rsibox-matcha-cta-fg: #FFFFFF;
    --rsibox-cocoa: #6B4423;
    --rsibox-amber: #B45309;
    --rsibox-cherry: #C82538;

    --rsibox-matcha-tint: color-mix(in srgb, var(--rsibox-matcha) 10%, transparent);
    --rsibox-matcha-tint-hover: color-mix(in srgb, var(--rsibox-matcha) 16%, transparent);
    --rsibox-matcha-border: color-mix(in srgb, var(--rsibox-matcha) 38%, var(--border));
    --rsibox-cocoa-tint: color-mix(in srgb, var(--rsibox-cocoa) 9%, transparent);
    --rsibox-cocoa-border: color-mix(in srgb, var(--rsibox-cocoa) 30%, var(--border));
    --rsibox-amber-tint: color-mix(in srgb, var(--rsibox-amber) 11%, transparent);
    --rsibox-amber-border: color-mix(in srgb, var(--rsibox-amber) 38%, transparent);
    --rsibox-cherry-tint: color-mix(in srgb, var(--rsibox-cherry) 11%, transparent);
    --rsibox-cherry-border: color-mix(in srgb, var(--rsibox-cherry) 40%, transparent);
  }

  body.vscode-light,
  body.vscode-high-contrast-light {
    color-scheme: light;
  }

  body.vscode-dark,
  body.vscode-high-contrast:not(.vscode-high-contrast-light) {
    color-scheme: dark;
    --surface-subtle: color-mix(in srgb, var(--vscode-foreground) 5%, transparent);
    --surface-hover: var(--vscode-toolbar-hoverBackground, color-mix(in srgb, var(--vscode-foreground) 11%, transparent));
    --border-strong: color-mix(in srgb, var(--vscode-foreground) 26%, var(--border));

    /* RSIBox restrained semantic accents — Dark theme */
    --rsibox-matcha: #8BC34A;
    --rsibox-matcha-cta: #64752E;
    --rsibox-matcha-cta-hover: #738736;
    --rsibox-matcha-cta-fg: #FFFFFF;
    --rsibox-cocoa: #D4A373;
    --rsibox-amber: #F59E0B;
    --rsibox-cherry: #F87171;

    --rsibox-matcha-tint: color-mix(in srgb, var(--rsibox-matcha) 13%, transparent);
    --rsibox-matcha-tint-hover: color-mix(in srgb, var(--rsibox-matcha) 21%, transparent);
    --rsibox-matcha-border: color-mix(in srgb, var(--rsibox-matcha) 42%, var(--border));
    --rsibox-cocoa-tint: color-mix(in srgb, var(--rsibox-cocoa) 12%, transparent);
    --rsibox-cocoa-border: color-mix(in srgb, var(--rsibox-cocoa) 34%, var(--border));
    --rsibox-amber-tint: color-mix(in srgb, var(--rsibox-amber) 14%, transparent);
    --rsibox-amber-border: color-mix(in srgb, var(--rsibox-amber) 42%, transparent);
    --rsibox-cherry-tint: color-mix(in srgb, var(--rsibox-cherry) 14%, transparent);
    --rsibox-cherry-border: color-mix(in srgb, var(--rsibox-cherry) 44%, transparent);
  }

  @media (prefers-color-scheme: dark) {
    body:not(.vscode-light):not(.vscode-high-contrast-light) {
      color-scheme: dark;
      --surface-subtle: color-mix(in srgb, var(--vscode-foreground) 5%, transparent);
      --surface-hover: var(--vscode-toolbar-hoverBackground, color-mix(in srgb, var(--vscode-foreground) 11%, transparent));
      --border-strong: color-mix(in srgb, var(--vscode-foreground) 26%, var(--border));

      --rsibox-matcha: #8BC34A;
      --rsibox-matcha-cta: #64752E;
      --rsibox-matcha-cta-hover: #738736;
      --rsibox-matcha-cta-fg: #FFFFFF;
      --rsibox-cocoa: #D4A373;
      --rsibox-amber: #F59E0B;
      --rsibox-cherry: #F87171;

      --rsibox-matcha-tint: color-mix(in srgb, var(--rsibox-matcha) 13%, transparent);
      --rsibox-matcha-tint-hover: color-mix(in srgb, var(--rsibox-matcha) 21%, transparent);
      --rsibox-matcha-border: color-mix(in srgb, var(--rsibox-matcha) 42%, var(--border));
      --rsibox-cocoa-tint: color-mix(in srgb, var(--rsibox-cocoa) 12%, transparent);
      --rsibox-cocoa-border: color-mix(in srgb, var(--rsibox-cocoa) 34%, var(--border));
      --rsibox-amber-tint: color-mix(in srgb, var(--rsibox-amber) 14%, transparent);
      --rsibox-amber-border: color-mix(in srgb, var(--rsibox-amber) 42%, transparent);
      --rsibox-cherry-tint: color-mix(in srgb, var(--rsibox-cherry) 14%, transparent);
      --rsibox-cherry-border: color-mix(in srgb, var(--rsibox-cherry) 44%, transparent);
    }
  }

  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 0;
    font-family: var(--vscode-font-family);
    font-size: var(--vscode-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-sideBar-background);
    line-height: 1.4;
  }
  button {
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
    border: none;
    border-radius: var(--radius-sm);
    color: inherit;
    background: transparent;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
  }
  button:focus-visible, input:focus-visible, select:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 1px;
  }
  button:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .header {
    position: sticky;
    top: 0;
    z-index: 10;
    background: var(--vscode-sideBar-background);
    border-bottom: 1px solid var(--border);
    padding: 10px 12px 9px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--vscode-foreground);
    flex-shrink: 0;
  }
  .project-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 24px;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--card-bg);
    font-size: 11.5px;
    font-weight: 500;
    max-width: 150px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .project-pill:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--surface-hover);
  }
  .project-pill .chevron {
    opacity: 0.65;
    font-size: 10px;
  }
  .header-actions {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .icon-btn {
    width: 26px;
    height: 26px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: var(--radius-sm);
    color: var(--muted);
  }
  .icon-btn:hover:not(:disabled) {
    color: var(--vscode-foreground);
    background: var(--surface-hover);
  }
  .icon-btn.spinning svg {
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  /* Single restrained solid primary CTA (+ New Box / onboarding / create submit) */
  .btn-primary {
    background: var(--rsibox-matcha-cta);
    color: var(--rsibox-matcha-cta-fg);
    border: 1px solid transparent;
    height: 26px;
    padding: 0 10px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
  }
  .btn-primary:hover:not(:disabled) {
    background: var(--rsibox-matcha-cta-hover);
  }
  .btn-secondary {
    background: var(--surface-subtle);
    color: var(--vscode-foreground);
    border: 1px solid var(--border);
    height: 26px;
    padding: 0 9px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
  }
  .btn-secondary:hover:not(:disabled) {
    background: var(--surface-hover);
    border-color: var(--border-strong);
  }

  .header-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--muted);
  }
  .live-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    display: inline-block;
    flex-shrink: 0;
  }
  .dot-green {
    background: var(--rsibox-matcha);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--rsibox-matcha) 24%, transparent);
  }
  .dot-amber {
    background: var(--rsibox-amber);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--rsibox-amber) 24%, transparent);
  }
  .dot-red {
    background: var(--rsibox-cherry);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--rsibox-cherry) 22%, transparent);
  }
  .dot-muted {
    background: var(--muted);
    opacity: 0.55;
  }

  .filter-tabs {
    display: inline-flex;
    gap: 2px;
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    padding: 1px;
  }
  .filter-tab {
    font-size: 10.5px;
    padding: 2px 7px;
    border-radius: 3px;
    color: var(--muted);
  }
  .filter-tab:hover:not(.active) {
    color: var(--vscode-foreground);
  }
  .filter-tab.active {
    background: var(--surface-hover);
    color: var(--vscode-foreground);
    font-weight: 600;
  }

  .content {
    padding: 10px 12px 18px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .banner {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 9px 10px;
    font-size: 12px;
    background: var(--card-bg);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .banner-error {
    border-color: var(--rsibox-cherry-border);
    background: var(--rsibox-cherry-tint);
  }
  .banner-progress {
    border-color: var(--rsibox-matcha-border);
    background: var(--rsibox-matcha-tint);
  }
  .banner-title {
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .banner-text {
    color: var(--muted);
    word-break: break-word;
    font-size: 11.5px;
  }
  .banner-actions {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }

  .onboarding-card {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--card-bg);
    padding: 16px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .onboarding-title {
    font-size: 13.5px;
    font-weight: 600;
    margin: 0;
  }
  .onboarding-desc {
    font-size: 12px;
    color: var(--muted);
    margin: 0;
  }
  .code-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 9px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--vscode-sideBar-background);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 12px;
  }

  /* Create Panel */
  .create-panel {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--card-bg);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .create-panel.hidden { display: none; }
  /* Initially hidden; the script toggles element.style.display (CSSOM is CSP-safe,
     whereas inline style attributes are blocked by the nonce-only style-src). */
  #filterTabs, #errorBanner, #createProgressBanner { display: none; }
  .create-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .create-title {
    font-size: 12.5px;
    font-weight: 600;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field-label {
    font-size: 11px;
    color: var(--muted);
    font-weight: 500;
    display: flex;
    justify-content: space-between;
  }
  .text-input {
    width: 100%;
    padding: 5px 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--vscode-input-border, var(--border));
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font-family: inherit;
    font-size: 12px;
  }
  .pill-group {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .pill {
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--vscode-sideBar-background);
    font-size: 11.5px;
    color: var(--vscode-foreground);
  }
  .pill:hover:not(:disabled) {
    border-color: var(--border-strong);
    background: var(--surface-hover);
  }
  .pill.selected {
    background: var(--rsibox-matcha-tint);
    color: var(--rsibox-matcha);
    border-color: var(--rsibox-matcha);
    font-weight: 600;
  }
  .grid-3 {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
  }
  .stepper-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 4px;
  }
  .stepper {
    display: inline-flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    overflow: hidden;
  }
  .stepper button {
    width: 24px;
    height: 24px;
    border-radius: 0;
    background: var(--vscode-sideBar-background);
  }
  .stepper button:hover:not(:disabled) {
    background: var(--surface-hover);
  }
  .stepper span {
    padding: 0 9px;
    font-size: 12px;
    font-variant-numeric: tabular-nums;
  }
  .create-footer {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    padding-top: 2px;
  }

  /* Box Cards */
  .box-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .box-card {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--card-bg);
    padding: 11px 12px;
    display: flex;
    flex-direction: column;
    gap: 9px;
    transition: border-color 140ms ease;
  }
  .box-card:hover {
    border-color: var(--border-strong);
  }
  .box-top {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  .box-identity {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .box-name {
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
    line-height: 1.3;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .box-meta-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .box-id-btn {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    color: var(--muted);
    padding: 1px 0;
    text-align: left;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    overflow: hidden;
  }
  .box-id-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .box-id-btn .copy-ico {
    flex-shrink: 0;
    opacity: 0.45;
    transition: opacity 120ms ease;
  }
  .box-id-btn:hover {
    color: var(--vscode-foreground);
  }
  .box-id-btn:hover .copy-ico {
    opacity: 0.9;
  }
  .box-id-btn.copied {
    color: var(--rsibox-matcha);
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 20px;
    padding: 0 7px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    line-height: 1;
    text-transform: lowercase;
    border: 1px solid var(--border);
    flex-shrink: 0;
  }
  .status-running {
    color: var(--rsibox-matcha);
    border-color: var(--rsibox-matcha-border);
    background: var(--rsibox-matcha-tint);
  }
  .status-pending {
    color: var(--rsibox-amber);
    border-color: var(--rsibox-amber-border);
    background: var(--rsibox-amber-tint);
  }
  .status-failed {
    color: var(--rsibox-cherry);
    border-color: var(--rsibox-cherry-border);
    background: var(--rsibox-cherry-tint);
  }
  .status-stopped {
    color: var(--muted);
    background: var(--surface-subtle);
  }

  /* Unified Metadata Pills & Resource Summary */
  .box-specs {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    font-size: 11px;
    color: var(--muted);
  }
  .meta-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 6px;
    border-radius: var(--radius-sm);
    font-size: 10.5px;
    font-weight: 500;
    line-height: 1;
    border: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--vscode-foreground);
    white-space: nowrap;
  }
  .meta-pill-gpu {
    font-weight: 600;
  }
  .meta-pill-gpu.active {
    color: var(--rsibox-matcha);
    border-color: var(--rsibox-matcha-border);
    background: var(--rsibox-matcha-tint);
  }
  .meta-pill-region {
    color: var(--muted);
  }
  .spec-summary {
    font-size: 11px;
    color: var(--muted);
    line-height: 1.4;
  }

  /* TTL Urgency Ramp */
  .ttl-block {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .ttl-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--muted);
  }
  .ttl-val.normal { color: var(--vscode-foreground); font-weight: 500; }
  .ttl-val.warn { color: var(--rsibox-amber); font-weight: 600; }
  .ttl-val.critical, .ttl-val.expired { color: var(--rsibox-cherry); font-weight: 600; }
  .ttl-track {
    height: 3px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--vscode-foreground) 12%, transparent);
    overflow: hidden;
  }
  .ttl-bar {
    height: 100%;
    border-radius: 999px;
    background: var(--rsibox-matcha);
    transition: width 400ms linear, background-color 200ms ease;
  }
  .ttl-bar.warn { background: var(--rsibox-amber); }
  .ttl-bar.critical, .ttl-bar.expired { background: var(--rsibox-cherry); }

  /* De-noised Card Actions (outlined / subtle surface buttons) */
  .box-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 5px;
    padding-top: 1px;
  }
  .card-btn {
    height: 26px;
    padding: 0 9px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-subtle);
    color: var(--vscode-foreground);
    font-size: 11.5px;
    font-weight: 500;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
  }
  .card-btn:hover:not(:disabled) {
    background: var(--surface-hover);
    border-color: var(--border-strong);
  }
  .card-btn-accent {
    flex: 1 1 auto;
    font-weight: 600;
    border-color: var(--rsibox-matcha-border);
    background: var(--rsibox-matcha-tint);
    color: var(--vscode-foreground);
  }
  .card-btn-accent:hover:not(:disabled) {
    background: var(--rsibox-matcha-tint-hover);
    border-color: var(--rsibox-matcha);
  }
  .card-btn-more {
    width: 26px;
    padding: 0;
    font-weight: 700;
    letter-spacing: 1px;
    color: var(--muted);
  }
  .card-btn-more:hover:not(:disabled) {
    color: var(--vscode-foreground);
  }

  .limits-note {
    font-size: 11px;
    color: var(--muted);
    padding: 2px 2px 0;
  }
</style>
</head>
<body>
  <header class="header">
    <div class="header-top">
      <div class="brand">
        <span class="brand-mark">${RSIBOX_MARK_SVG}</span>
        <button id="projectBtn" class="project-pill" title="Switch RSIBox project">
          <span id="projectLabel">RSIBox</span>
          <span class="chevron">▾</span>
        </button>
      </div>
      <div class="header-actions">
        <button id="refreshBtn" class="icon-btn" title="Refresh boxes">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d="M13.45 5.65A5.5 5.5 0 0 0 2.72 6.5H1.2a7 7 0 0 1 13.38-1.45l1.02-1.02V8h-3.97l1.82-2.35zM2.55 10.35A5.5 5.5 0 0 0 13.28 9.5h1.52a7 7 0 0 1-13.38 1.45L.4 11.97V8h3.97l-1.82 2.35z"/>
          </svg>
        </button>
        <button id="newBoxBtn" class="btn-primary" title="Create a new Box">+ New Box</button>
      </div>
    </div>
    <div class="header-meta" id="headerMeta">
      <span class="live-status" id="liveStatus">
        <span class="dot dot-muted"></span>
        <span>Connecting…</span>
      </span>
      <div class="filter-tabs" id="filterTabs">
        <button class="filter-tab active" data-filter="active">Active</button>
        <button class="filter-tab" data-filter="all">All</button>
      </div>
    </div>
  </header>

  <main class="content">
    <div id="errorBanner" class="banner banner-error"></div>
    <div id="createProgressBanner" class="banner banner-progress"></div>
    <section id="createPanel" class="create-panel hidden"></section>
    <section id="mainBody"></section>
  </main>

<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();

  let appState = null;
  let filterMode = 'active';
  let createOpen = false;
  let createForm = {
    name: '',
    accelerator: '',
    acceleratorCount: 1,
    preset: 'dev',
    cores: 2,
    memoryGiB: 4,
    diskGiB: 50,
    life: '4h',
    network: 'gateway',
  };

  const ACTIVE_STATES = new Set(${JSON.stringify(ACTIVE_BOX_STATES)});
  const TERMINAL_STATES = new Set(${JSON.stringify(TERMINAL_BOX_STATES)});

  const projectBtn = document.getElementById('projectBtn');
  const projectLabel = document.getElementById('projectLabel');
  const refreshBtn = document.getElementById('refreshBtn');
  const newBoxBtn = document.getElementById('newBoxBtn');
  const liveStatus = document.getElementById('liveStatus');
  const filterTabs = document.getElementById('filterTabs');
  const errorBanner = document.getElementById('errorBanner');
  const createProgressBanner = document.getElementById('createProgressBanner');
  const createPanel = document.getElementById('createPanel');
  const mainBody = document.getElementById('mainBody');

  projectBtn.addEventListener('click', () => vscode.postMessage({ type: 'switchProject' }));
  refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  newBoxBtn.addEventListener('click', () => {
    createOpen = !createOpen;
    renderCreatePanel();
  });

  filterTabs.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-filter]');
    if (!btn) return;
    filterMode = btn.dataset.filter;
    for (const el of filterTabs.querySelectorAll('button[data-filter]')) {
      el.classList.toggle('active', el.dataset.filter === filterMode);
    }
    renderMainBody();
  });

  const esc = ${escapeHtml.toString()};

  function parseLifeMs(life) {
    if (!life) return null;
    const re = /(\\d+)\\s*(d|h|m|s)/gi;
    let total = 0;
    let m;
    while ((m = re.exec(life)) !== null) {
      const v = parseInt(m[1], 10);
      const u = m[2].toLowerCase();
      if (u === 'd') total += v * 86400000;
      else if (u === 'h') total += v * 3600000;
      else if (u === 'm') total += v * 60000;
      else if (u === 's') total += v * 1000;
    }
    return total > 0 ? total : null;
  }

  function formatDuration(ms) {
    if (ms <= 0) return '0s';
    const sec = Math.floor(ms / 1000);
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (d > 0) return h > 0 ? d + 'd ' + h + 'h' : d + 'd';
    if (h > 0) return m > 0 ? h + 'h ' + m + 'm' : h + 'h';
    if (m > 0) return m < 15 ? m + 'm ' + s + 's' : m + 'm';
    return s + 's';
  }

  function computeTtl(box, nowMs) {
    if (TERMINAL_STATES.has(box.state)) {
      return { text: '—', pct: null, urgency: 'none' };
    }
    if (box.expiresMs == null) {
      return { text: box.life ? box.life + ' (pending)' : 'Unlimited', pct: null, urgency: 'none' };
    }
    const rem = box.expiresMs - nowMs;
    const total = parseLifeMs(box.life);
    if (rem <= 0) {
      return { text: 'Expired', pct: 0, urgency: 'expired' };
    }
    const pct = total ? Math.max(0, Math.min(100, (rem / total) * 100)) : null;
    let urgency = 'normal';
    if (rem < 5 * 60000) urgency = 'critical';
    else if (rem < 15 * 60000) urgency = 'warn';
    return { text: formatDuration(rem) + ' left', pct, urgency };
  }

  function shortBoxId(id) {
    const s = String(id ?? '');
    return s.length > 16 ? s.slice(0, 12) + '…' : s;
  }

  const COPY_ICON_SVG = '<svg class="copy-ico" width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V2zm2-1a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1H6z"/><path d="M2 5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-1h1v1a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h1v1H2z"/></svg>';

  function formatMem(mb) {
    if (!mb || mb <= 0) return null;
    if (mb >= 1024) {
      const gib = mb / 1024;
      return Number.isInteger(gib) ? gib + ' GiB' : gib.toFixed(1) + ' GiB';
    }
    return mb + ' MiB';
  }

  function formatAcc(acc) {
    if (!acc) return null;
    const name = (acc.model || acc.class || 'GPU').toUpperCase();
    return name + ' ×' + (acc.count || 1);
  }

  function isCodeCompatible(box) {
    if (TERMINAL_STATES.has(box.state)) return { ok: false, reason: 'Box is ' + box.state };
    if (box.runtime && box.runtime !== 'sandbox-vm') return { ok: false, reason: 'Requires Linux sandbox-vm' };
    if (box.network !== 'gateway') return { ok: false, reason: 'Requires gateway networking' };
    if (Array.isArray(box.allowedHosts) && box.allowedHosts.length > 0 && !box.allowedHosts.includes('*')) {
      return { ok: false, reason: 'Requires unrestricted gateway networking' };
    }
    return { ok: true };
  }

  function renderHeader() {
    if (!appState) return;
    const isAuthed = appState.status === 'ready' || (appState.status === 'error' && appState.boxes.length > 0);
    projectLabel.textContent = appState.currentProject || 'RSIBox';
    projectBtn.disabled = !isAuthed;
    newBoxBtn.disabled = !isAuthed || appState.creating;
    refreshBtn.classList.toggle('spinning', Boolean(appState.refreshing));

    const activeCount = appState.boxes.filter((b) => ACTIVE_STATES.has(b.state)).length;
    const totalCount = appState.boxes.length;

    if (appState.status === 'loading') {
      liveStatus.innerHTML = '<span class="dot dot-amber"></span><span>Loading…</span>';
    } else if (appState.status === 'not_authenticated') {
      liveStatus.innerHTML = '<span class="dot dot-amber"></span><span>Signed out</span>';
    } else if (appState.status === 'error' && totalCount === 0) {
      liveStatus.innerHTML = '<span class="dot dot-red"></span><span>Error</span>';
    } else {
      const dotClass = activeCount > 0 ? 'dot-green' : 'dot-muted';
      const label = activeCount === 1 ? '1 active box' : activeCount + ' active boxes';
      liveStatus.innerHTML = '<span class="dot ' + dotClass + '"></span><span>' + esc(label) + '</span>';
    }

    const hasInactive = totalCount > activeCount;
    filterTabs.style.display = isAuthed && hasInactive ? 'inline-flex' : 'none';
    if (!hasInactive) filterMode = 'active';
  }

  function renderBanners() {
    if (!appState) return;
    if (appState.status === 'error' && appState.errorMessage) {
      errorBanner.style.display = 'flex';
      errorBanner.innerHTML =
        '<div class="banner-title">RSIBox Error</div>' +
        '<div class="banner-text">' + esc(appState.errorMessage) + '</div>' +
        '<div class="banner-actions">' +
          '<button class="btn-secondary" data-act="retry">Retry</button>' +
          '<button class="btn-secondary" data-act="output">View Output</button>' +
        '</div>';
      errorBanner.querySelector('[data-act="retry"]')?.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
      errorBanner.querySelector('[data-act="output"]')?.addEventListener('click', () => vscode.postMessage({ type: 'showOutput' }));
    } else {
      errorBanner.style.display = 'none';
      errorBanner.innerHTML = '';
    }

    if (appState.creating) {
      createProgressBanner.style.display = 'flex';
      createProgressBanner.innerHTML =
        '<div class="banner-title"><span class="dot dot-amber"></span>Creating Box…</div>' +
        '<div class="banner-text">' + esc(appState.createProgress || 'Submitting request to RSIBox…') + '</div>';
    } else {
      createProgressBanner.style.display = 'none';
      createProgressBanner.innerHTML = '';
    }
  }

  function renderCreatePanel() {
    if (!appState || !createOpen || appState.status !== 'ready') {
      createPanel.classList.add('hidden');
      return;
    }
    createPanel.classList.remove('hidden');

    const offeredGpus = appState.offers?.gpus?.offered ?? [];
    const maxAcc = appState.offers?.limits?.maxAccelerators ?? 8;
    const maxLifeSec = appState.offers?.limits?.maxLifeSeconds ?? null;

    const lifeOptions = [
      { label: '1h', sec: 3600 },
      { label: '4h', sec: 14400 },
      { label: '8h', sec: 28800 },
      { label: '24h', sec: 86400 },
    ].filter((opt) => maxLifeSec === null || opt.sec <= maxLifeSec);

    if (lifeOptions.length > 0 && !lifeOptions.some((o) => o.label === createForm.life)) {
      createForm.life = lifeOptions[lifeOptions.length - 1].label;
    }

    const gpuPills = [
      '<button type="button" class="pill ' + (createForm.accelerator === '' ? 'selected' : '') + '" data-gpu="">CPU Only</button>',
      ...offeredGpus.map((gpu) =>
        '<button type="button" class="pill ' + (createForm.accelerator === gpu ? 'selected' : '') + '" data-gpu="' + esc(gpu) + '">' + esc(gpu.toUpperCase()) + '</button>'
      ),
    ].join('');

    const gpuCountHtml = createForm.accelerator
      ? '<div class="stepper-row">' +
          '<span class="field-label">GPU Count</span>' +
          '<div class="stepper">' +
            '<button type="button" id="gpuDec" ' + (createForm.acceleratorCount <= 1 ? 'disabled' : '') + '>−</button>' +
            '<span>' + createForm.acceleratorCount + '</span>' +
            '<button type="button" id="gpuInc" ' + (createForm.acceleratorCount >= maxAcc ? 'disabled' : '') + '>+</button>' +
          '</div>' +
        '</div>'
      : '';

    const presetHtml = [
      { id: 'dev', label: 'Dev · 2C / 4 GiB' },
      { id: 'gpu', label: 'GPU · 8C / 32 GiB' },
      { id: 'custom', label: 'Custom' },
    ].map((p) =>
      '<button type="button" class="pill ' + (createForm.preset === p.id ? 'selected' : '') + '" data-preset="' + p.id + '">' + p.label + '</button>'
    ).join('');

    const customResourcesHtml = createForm.preset === 'custom'
      ? '<div class="grid-3">' +
          '<label class="field"><span class="field-label">vCPUs</span><input id="inpCores" class="text-input" type="number" min="1" max="256" value="' + createForm.cores + '" /></label>' +
          '<label class="field"><span class="field-label">RAM (GiB)</span><input id="inpMem" class="text-input" type="number" min="1" max="2048" value="' + createForm.memoryGiB + '" /></label>' +
          '<label class="field"><span class="field-label">Disk (GiB)</span><input id="inpDisk" class="text-input" type="number" min="8" max="4096" value="' + createForm.diskGiB + '" /></label>' +
        '</div>'
      : '';

    const lifeHtml = lifeOptions.map((o) =>
      '<button type="button" class="pill ' + (createForm.life === o.label ? 'selected' : '') + '" data-life="' + o.label + '">' + o.label + '</button>'
    ).join('');

    const netHtml = ['gateway', 'none'].map((n) =>
      '<button type="button" class="pill ' + (createForm.network === n ? 'selected' : '') + '" data-net="' + n + '">' + (n === 'gateway' ? 'Gateway (VS Code)' : 'None (Isolated)') + '</button>'
    ).join('');

    createPanel.innerHTML =
      '<div class="create-header">' +
        '<span class="create-title">Create New Box</span>' +
        '<button type="button" id="closeCreateBtn" class="icon-btn" title="Close">✕</button>' +
      '</div>' +
      '<div class="field">' +
        '<span class="field-label">Name (optional)</span>' +
        '<input id="inpName" class="text-input" type="text" placeholder="e.g. dev-h100" value="' + esc(createForm.name) + '" />' +
      '</div>' +
      '<div class="field">' +
        '<span class="field-label">Compute</span>' +
        '<div class="pill-group">' + gpuPills + '</div>' +
        gpuCountHtml +
      '</div>' +
      '<div class="field">' +
        '<span class="field-label">Resources</span>' +
        '<div class="pill-group">' + presetHtml + '</div>' +
        customResourcesHtml +
      '</div>' +
      '<div class="field">' +
        '<span class="field-label">Lifetime</span>' +
        '<div class="pill-group">' + lifeHtml + '</div>' +
      '</div>' +
      '<div class="field">' +
        '<span class="field-label">Network</span>' +
        '<div class="pill-group">' + netHtml + '</div>' +
      '</div>' +
      '<div class="create-footer">' +
        '<button type="button" id="cancelCreateBtn" class="btn-secondary">Cancel</button>' +
        '<button type="button" id="submitCreateBtn" class="btn-primary" ' + (appState.creating ? 'disabled' : '') + '>Create Box</button>' +
      '</div>';

    createPanel.querySelector('#closeCreateBtn')?.addEventListener('click', () => {
      createOpen = false;
      renderCreatePanel();
    });
    createPanel.querySelector('#cancelCreateBtn')?.addEventListener('click', () => {
      createOpen = false;
      renderCreatePanel();
    });
    createPanel.querySelector('#inpName')?.addEventListener('input', (e) => {
      createForm.name = e.target.value;
    });
    createPanel.querySelectorAll('[data-gpu]').forEach((btn) => {
      btn.addEventListener('click', () => {
        createForm.accelerator = btn.dataset.gpu;
        if (createForm.accelerator && createForm.preset === 'dev') {
          createForm.preset = 'gpu';
          createForm.cores = 8;
          createForm.memoryGiB = 32;
          createForm.diskGiB = 100;
        } else if (!createForm.accelerator && createForm.preset === 'gpu') {
          createForm.preset = 'dev';
          createForm.cores = 2;
          createForm.memoryGiB = 4;
          createForm.diskGiB = 50;
        }
        renderCreatePanel();
      });
    });
    createPanel.querySelector('#gpuDec')?.addEventListener('click', () => {
      createForm.acceleratorCount = Math.max(1, createForm.acceleratorCount - 1);
      renderCreatePanel();
    });
    createPanel.querySelector('#gpuInc')?.addEventListener('click', () => {
      createForm.acceleratorCount = Math.min(maxAcc, createForm.acceleratorCount + 1);
      renderCreatePanel();
    });
    createPanel.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        createForm.preset = btn.dataset.preset;
        if (createForm.preset === 'dev') {
          createForm.cores = 2;
          createForm.memoryGiB = 4;
          createForm.diskGiB = 50;
        } else if (createForm.preset === 'gpu') {
          createForm.cores = 8;
          createForm.memoryGiB = 32;
          createForm.diskGiB = 100;
        }
        renderCreatePanel();
      });
    });
    createPanel.querySelector('#inpCores')?.addEventListener('input', (e) => {
      createForm.cores = Math.max(1, parseInt(e.target.value, 10) || 2);
    });
    createPanel.querySelector('#inpMem')?.addEventListener('input', (e) => {
      createForm.memoryGiB = Math.max(1, parseInt(e.target.value, 10) || 4);
    });
    createPanel.querySelector('#inpDisk')?.addEventListener('input', (e) => {
      createForm.diskGiB = Math.max(8, parseInt(e.target.value, 10) || 50);
    });
    createPanel.querySelectorAll('[data-life]').forEach((btn) => {
      btn.addEventListener('click', () => {
        createForm.life = btn.dataset.life;
        renderCreatePanel();
      });
    });
    createPanel.querySelectorAll('[data-net]').forEach((btn) => {
      btn.addEventListener('click', () => {
        createForm.network = btn.dataset.net;
        renderCreatePanel();
      });
    });
    createPanel.querySelector('#submitCreateBtn')?.addEventListener('click', () => {
      vscode.postMessage({
        type: 'createBox',
        payload: {
          name: createForm.name.trim() || undefined,
          cores: createForm.cores,
          memoryGiB: createForm.memoryGiB,
          diskGiB: createForm.diskGiB,
          accelerator: createForm.accelerator || undefined,
          acceleratorCount: createForm.accelerator ? createForm.acceleratorCount : undefined,
          life: createForm.life,
          network: createForm.network,
        },
      });
    });
  }

  function renderMainBody() {
    if (!appState) return;

    if (appState.status === 'loading') {
      mainBody.innerHTML = '<div class="onboarding-card"><p class="onboarding-desc">Connecting to RSIBox…</p></div>';
      return;
    }

    if (appState.status === 'not_authenticated') {
      mainBody.innerHTML =
        '<div class="onboarding-card">' +
          '<h3 class="onboarding-title">Sign in to RSIBox</h3>' +
          '<p class="onboarding-desc">Connect directly with an RSIBox API key (stored securely in VS Code), or authenticate via <code>RSIBOX_API_KEY</code> or a saved <code>rsibox login</code> session.</p>' +
          '<div class="banner-actions">' +
            '<button class="btn-primary" id="signInBtn">Sign in with API Key</button>' +
            '<button class="btn-secondary" id="getKeyBtn">Get API Key</button>' +
            '<button class="btn-secondary" id="recheckAuthBtn">Refresh</button>' +
          '</div>' +
        '</div>';
      mainBody.querySelector('#signInBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'login' }));
      mainBody.querySelector('#getKeyBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'openPortal' }));
      mainBody.querySelector('#recheckAuthBtn')?.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
      return;
    }

    const boxes = filterMode === 'active'
      ? appState.boxes.filter((b) => ACTIVE_STATES.has(b.state))
      : appState.boxes;

    if (boxes.length === 0) {
      const limitsParts = [];
      if (appState.offers?.limits?.maxSandboxes) limitsParts.push('Max ' + appState.offers.limits.maxSandboxes + ' boxes');
      if (appState.offers?.gpus?.offered?.length) limitsParts.push('GPUs: ' + appState.offers.gpus.offered.join(', ').toUpperCase());
      const limitsText = limitsParts.length ? '<div class="limits-note">' + esc(limitsParts.join(' · ')) + '</div>' : '';

      mainBody.innerHTML =
        '<div class="onboarding-card">' +
          '<h3 class="onboarding-title">No active boxes</h3>' +
          '<p class="onboarding-desc">Spin up a cloud CPU or GPU sandbox and connect directly in Desktop VS Code or vscode.dev.</p>' +
          limitsText +
          '<div class="banner-actions">' +
            '<button class="btn-primary" id="emptyCreateBtn">+ Create your first Box</button>' +
          '</div>' +
        '</div>';
      mainBody.querySelector('#emptyCreateBtn')?.addEventListener('click', () => {
        createOpen = true;
        renderCreatePanel();
      });
      return;
    }

    const now = Date.now();
    const cardsHtml = boxes.map((box) => {
      const displayName = box.name || box.id.slice(0, 12);
      const statusClass = box.state === 'running'
        ? 'status-running'
        : ACTIVE_STATES.has(box.state)
          ? 'status-pending'
          : box.state === 'failed'
            ? 'status-failed'
            : 'status-stopped';
      const dotClass = box.state === 'running'
        ? 'dot-green'
        : ACTIVE_STATES.has(box.state)
          ? 'dot-amber'
          : box.state === 'failed'
            ? 'dot-red'
            : 'dot-muted';

      const accLabel = formatAcc(box.accelerator);
      const specs = [];
      if (box.vcpus != null) specs.push(box.vcpus + ' vCPU');
      const mem = formatMem(box.memoryMb);
      if (mem) specs.push(mem);
      const disk = formatMem(box.diskMb);
      if (disk) specs.push(disk + ' disk');
      if (box.network) specs.push(box.network);

      const ttl = computeTtl(box, now);
      const compat = isCodeCompatible(box);
      const isConnecting = appState.connectingBoxId === box.id;
      const isJupyterStarting = Array.isArray(appState.startingJupyterBoxIds) && appState.startingJupyterBoxIds.includes(box.id);
      const isRunning = box.state === 'running';

      const ttlHtml = !TERMINAL_STATES.has(box.state)
        ? '<div class="ttl-block" data-ttl-box="' + esc(box.id) + '">' +
            '<div class="ttl-row">' +
              '<span>TTL</span>' +
              '<span class="ttl-val ' + ttl.urgency + '" data-ttl-text="' + esc(box.id) + '">' + esc(ttl.text) + '</span>' +
            '</div>' +
            (ttl.pct !== null
              ? '<div class="ttl-track"><div class="ttl-bar ' + ttl.urgency + '" data-ttl-bar="' + esc(box.id) + '"></div></div>'
              : '') +
          '</div>'
        : '';

      const shortId = shortBoxId(box.id);

      return (
        '<article class="box-card">' +
          '<div class="box-top">' +
            '<div class="box-identity">' +
              '<span class="box-name" title="' + esc(displayName) + '">' + esc(displayName) + '</span>' +
              '<div class="box-meta-row">' +
                '<button class="box-id-btn" data-copy-id="' + esc(box.id) + '" title="Copy Box ID: ' + esc(box.id) + '">' +
                  '<span class="box-id-text">' + esc(shortId) + '</span>' +
                  COPY_ICON_SVG +
                '</button>' +
              '</div>' +
            '</div>' +
            '<span class="status-pill ' + statusClass + '" title="' + esc(box.stateReason || box.state) + '">' +
              '<span class="dot ' + dotClass + '"></span>' + esc(box.state) +
            '</span>' +
          '</div>' +
          '<div class="box-specs">' +
            (accLabel ? '<span class="meta-pill meta-pill-gpu' + (isRunning ? ' active' : '') + '">' + esc(accLabel) + '</span>' : '') +
            (box.region ? '<span class="meta-pill meta-pill-region" title="Region">' + esc(box.region) + '</span>' : '') +
            (specs.length ? '<span class="spec-summary">' + esc(specs.join(' · ')) + '</span>' : '') +
          '</div>' +
          ttlHtml +
          '<div class="box-actions">' +
            '<button class="card-btn card-btn-accent" data-desktop="' + esc(box.id) + '" ' + (!compat.ok || isConnecting ? 'disabled' : '') + ' title="' + esc(compat.ok ? 'Connect via Remote Tunnels in Desktop VS Code' : compat.reason) + '">' +
              (isConnecting ? 'Connecting…' : 'Desktop VS Code') +
            '</button>' +
            '<button class="card-btn" data-jupyter="' + esc(box.id) + '" ' + (!isRunning || isConnecting || isJupyterStarting ? 'disabled' : '') + ' title="' + esc(isJupyterStarting ? 'Starting Jupyter server…' : isRunning ? 'Attach Jupyter Kernel (.ipynb) — private port connection' : 'Box must be running to attach Jupyter') + '">' +
              (isJupyterStarting ? 'Starting…' : 'Jupyter') +
            '</button>' +
            '<button class="card-btn" data-web="' + esc(box.id) + '" ' + (!compat.ok || isConnecting ? 'disabled' : '') + ' title="' + esc(compat.ok ? 'Open in vscode.dev in browser' : compat.reason) + '">Web</button>' +
            '<button class="card-btn card-btn-more" data-more="' + esc(box.id) + '" title="More actions">···</button>' +
          '</div>' +
        '</article>'
      );
    }).join('');

    mainBody.innerHTML = '<div class="box-list">' + cardsHtml + '</div>';

    mainBody.querySelectorAll('[data-copy-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.copyId;
        vscode.postMessage({ type: 'copyText', text: id, label: 'Box ID' });
        const labelEl = btn.querySelector('.box-id-text');
        if (!labelEl) return;
        const orig = labelEl.textContent;
        labelEl.textContent = 'Copied!';
        btn.classList.add('copied');
        setTimeout(() => {
          labelEl.textContent = orig;
          btn.classList.remove('copied');
        }, 1200);
      });
    });
    mainBody.querySelectorAll('[data-desktop]').forEach((btn) => {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'openDesktop', boxId: btn.dataset.desktop }));
    });
    mainBody.querySelectorAll('[data-jupyter]').forEach((btn) => {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'connectJupyter', boxId: btn.dataset.jupyter }));
    });
    mainBody.querySelectorAll('[data-web]').forEach((btn) => {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'openWeb', boxId: btn.dataset.web }));
    });
    mainBody.querySelectorAll('[data-more]').forEach((btn) => {
      btn.addEventListener('click', () => vscode.postMessage({ type: 'moreActions', boxId: btn.dataset.more }));
    });
    // Bar widths are applied through CSSOM rather than inline style attributes (CSP).
    tickTtls();
  }

  function tickTtls() {
    if (!appState || !appState.boxes || appState.boxes.length === 0) return;
    const now = Date.now();
    for (const box of appState.boxes) {
      if (TERMINAL_STATES.has(box.state) || box.expiresMs == null) continue;
      const ttl = computeTtl(box, now);
      const textEl = mainBody.querySelector('[data-ttl-text="' + CSS.escape(box.id) + '"]');
      if (textEl) {
        textEl.textContent = ttl.text;
        textEl.className = 'ttl-val ' + ttl.urgency;
      }
      const barEl = mainBody.querySelector('[data-ttl-bar="' + CSS.escape(box.id) + '"]');
      if (barEl && ttl.pct !== null) {
        barEl.style.width = ttl.pct.toFixed(1) + '%';
        barEl.className = 'ttl-bar ' + ttl.urgency;
      }
    }
  }

  let viewVisible = !document.hidden;
  let ttlTimer = null;

  function syncTtlTimer() {
    const hasExpiring = Boolean(
      appState &&
      appState.boxes &&
      appState.boxes.some((b) => !TERMINAL_STATES.has(b.state) && b.expiresMs != null),
    );
    const shouldRun = viewVisible && !document.hidden && hasExpiring;
    if (shouldRun && ttlTimer === null) {
      tickTtls();
      ttlTimer = setInterval(tickTtls, 1000);
    } else if (!shouldRun && ttlTimer !== null) {
      clearInterval(ttlTimer);
      ttlTimer = null;
    }
  }

  document.addEventListener('visibilitychange', syncTtlTimer);

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg) return;
    if (msg.type === 'state') {
      appState = msg.state;
      renderHeader();
      renderBanners();
      renderCreatePanel();
      renderMainBody();
      syncTtlTimer();
    } else if (msg.type === 'visibility') {
      viewVisible = Boolean(msg.visible);
      syncTtlTimer();
    } else if (msg.type === 'openCreatePanel') {
      createOpen = true;
      renderCreatePanel();
    } else if (msg.type === 'closeCreatePanel') {
      createOpen = false;
      renderCreatePanel();
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}
