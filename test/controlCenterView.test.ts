import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as vm from 'node:vm';
import type * as vscode from 'vscode';
import {
  buildControlCenterHtml,
  RsiboxControlCenterProvider,
  type ControlCenterState,
} from '../src/controlCenterView';
import { ACTIVE_BOX_STATES, TERMINAL_BOX_STATES } from '../src/parsers';

const NONCE = '0123456789abcdef0123456789abcdef';
const CSP_SOURCE = 'https://webview.example';
const html = buildControlCenterHtml(NONCE, CSP_SOURCE);

function extractScript(doc: string): string {
  const match = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(doc);
  assert.ok(match?.[1], 'webview script not found');
  return match[1];
}

function makeInitialState(): ControlCenterState {
  return {
    status: 'ready',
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
}

describe('Control Center webview HTML', () => {
  it('declares a strict nonce-based CSP', () => {
    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
    assert.ok(meta?.[1], 'CSP meta tag missing');
    const directives = new Map(
      meta[1].split(';').map((d) => {
        const [name = '', ...values] = d.trim().split(/\s+/);
        return [name, values.join(' ')] as const;
      }),
    );
    assert.equal(directives.get('default-src'), `'none'`);
    assert.equal(directives.get('script-src'), `'nonce-${NONCE}'`);
    assert.equal(directives.get('style-src'), `'nonce-${NONCE}'`);
    assert.equal(directives.get('img-src'), `${CSP_SOURCE} data:`);
    assert.equal(directives.get('base-uri'), `'none'`);
    assert.equal(directives.get('form-action'), `'none'`);
    for (const value of directives.values()) {
      assert.doesNotMatch(value, /unsafe-inline|unsafe-eval|\*/);
    }
  });

  it('puts the nonce on every <script> and <style> element', () => {
    const tags = html.match(/<(script|style)\b[^>]*>/g) ?? [];
    assert.equal(tags.length, 2);
    for (const tag of tags) {
      assert.ok(tag.includes(`nonce="${NONCE}"`), tag);
    }
  });

  it('never emits inline style attributes or inline event handlers (both blocked by the CSP)', () => {
    // Includes markup assembled by the script for innerHTML.
    for (const re of [/\sstyle\s*=\s*["']/i, /\son[a-z]+\s*=\s*["']/i]) {
      const hit = re.exec(html);
      assert.equal(
        hit,
        null,
        `found ${hit?.[0] ?? ''} near: ${html.slice(Math.max(0, (hit?.index ?? 0) - 80), (hit?.index ?? 0) + 80)}`,
      );
    }
  });

  it('ships a syntactically valid script without obsolete Jupyter :8888 ingress badge', () => {
    const script = extractScript(html);
    assert.doesNotThrow(() => new vm.Script(script, { filename: 'control-center.js' }));
    assert.equal(html.includes('Jupyter :8888'), false);
    assert.equal(html.includes('meta-pill-jupyter'), false);
    assert.ok(script.includes('startingJupyterBoxIds'));
    assert.ok(script.includes('visibilitychange'));
  });

  it('escapes interpolated values with the shared, unit-tested escapeHtml', () => {
    const script = extractScript(html);
    const context = vm.createContext({});
    const escDef = /const esc = ([\s\S]*?);\s*function parseLifeMs/.exec(script);
    assert.ok(escDef?.[1], 'esc definition not found');
    const esc = vm.runInContext(`(${escDef[1]})`, context) as (v: unknown) => string;
    assert.equal(esc(`<b title="x">'&`), '&lt;b title=&quot;x&quot;&gt;&#39;&amp;');
    assert.equal(esc(undefined), '');
  });

  it('matches statusBar TTL urgency thresholds (<5m critical, <15m warn)', () => {
    const script = extractScript(html);
    const fnBlock =
      /(function parseLifeMs[\s\S]*?function computeTtl[\s\S]*?\n {2}\})/.exec(script);
    assert.ok(fnBlock?.[1], 'TTL helper functions not found');
    const context = vm.createContext({
      TERMINAL_STATES: new Set(TERMINAL_BOX_STATES),
    });
    const computeTtl = vm.runInContext(
      `${fnBlock[1]}; computeTtl;`,
      context,
    ) as (box: { state: string; expiresMs: number | null; life: string | null }, now: number) => {
      urgency: string;
    };
    const now = 1_000_000;
    assert.equal(computeTtl({ state: 'running', expiresMs: now + 20 * 60_000, life: '1h' }, now).urgency, 'normal');
    assert.equal(computeTtl({ state: 'running', expiresMs: now + 10 * 60_000, life: '1h' }, now).urgency, 'warn');
    assert.equal(computeTtl({ state: 'running', expiresMs: now + 4 * 60_000, life: '1h' }, now).urgency, 'critical');
    assert.equal(computeTtl({ state: 'running', expiresMs: now - 1000, life: '1h' }, now).urgency, 'expired');
  });

  it('classifies box states exactly like the extension host', () => {
    const script = extractScript(html);
    assert.ok(script.includes(`const ACTIVE_STATES = new Set(${JSON.stringify(ACTIVE_BOX_STATES)});`));
    assert.ok(script.includes(`const TERMINAL_STATES = new Set(${JSON.stringify(TERMINAL_BOX_STATES)});`));
    assert.ok(ACTIVE_BOX_STATES.includes('starting'));
  });

  it('uses a fresh nonce per document', () => {
    assert.ok(!buildControlCenterHtml('another-nonce', CSP_SOURCE).includes(NONCE));
  });
});

describe('RsiboxControlCenterProvider', () => {
  it('queues openCreatePanel on cold open until webview posts ready, and posts visibility changes', () => {
    const posted: Array<Record<string, unknown>> = [];
    const visEvents: boolean[] = [];
    let onMessageCb: ((raw: unknown) => void) | undefined;
    let onVisCb: (() => void) | undefined;
    let visible = true;

    const fakeView = {
      get visible() {
        return visible;
      },
      show: () => undefined,
      webview: {
        cspSource: CSP_SOURCE,
        options: {},
        html: '',
        postMessage: async (msg: Record<string, unknown>) => {
          posted.push(msg);
          return true;
        },
        onDidReceiveMessage: (cb: (raw: unknown) => void) => {
          onMessageCb = cb;
          return { dispose: () => undefined };
        },
      },
      onDidChangeVisibility: (cb: () => void) => {
        onVisCb = cb;
        return { dispose: () => undefined };
      },
      onDidDispose: () => ({ dispose: () => undefined }),
    } as unknown as vscode.WebviewView;

    const provider = new RsiboxControlCenterProvider(makeInitialState(), {
      onMessage: () => undefined,
      onVisibilityChanged: (v) => visEvents.push(v),
    });

    // Cold open before resolveWebviewView
    provider.openCreatePanel();
    assert.equal(posted.length, 0);

    provider.resolveWebviewView(
      fakeView,
      {} as vscode.WebviewViewResolveContext,
      {} as vscode.CancellationToken,
    );
    // Still not posted until the webview script signals ready
    assert.equal(posted.length, 0);

    onMessageCb?.({ type: 'ready' });
    assert.deepEqual(
      posted.map((m) => m.type),
      ['state', 'visibility', 'openCreatePanel'],
    );
    assert.equal(posted[1]?.visible, true);

    visible = false;
    onVisCb?.();
    assert.deepEqual(visEvents, [false]);
    assert.deepEqual(posted[posted.length - 1], { type: 'visibility', visible: false });
  });
});
