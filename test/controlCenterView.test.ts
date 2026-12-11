import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as vm from 'node:vm';
import { buildControlCenterHtml } from '../src/controlCenterView';
import { ACTIVE_BOX_STATES, TERMINAL_BOX_STATES } from '../src/parsers';

const NONCE = '0123456789abcdef0123456789abcdef';
const CSP_SOURCE = 'https://webview.example';
const html = buildControlCenterHtml(NONCE, CSP_SOURCE);

function extractScript(doc: string): string {
  const match = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(doc);
  assert.ok(match?.[1], 'webview script not found');
  return match[1];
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
      assert.equal(hit, null, `found ${hit?.[0] ?? ''} near: ${html.slice(Math.max(0, (hit?.index ?? 0) - 80), (hit?.index ?? 0) + 80)}`);
    }
  });

  it('ships a syntactically valid script', () => {
    assert.doesNotThrow(() => new vm.Script(extractScript(html), { filename: 'control-center.js' }));
  });

  it('escapes interpolated values with the shared, unit-tested escapeHtml', () => {
    const script = extractScript(html);
    const context = vm.createContext({});
    // Evaluate only the `esc` definition from the shipped script.
    const escDef = /const esc = ([\s\S]*?);\s*function parseLifeMs/.exec(script);
    assert.ok(escDef?.[1], 'esc definition not found');
    const esc = vm.runInContext(`(${escDef[1]})`, context) as (v: unknown) => string;
    assert.equal(esc(`<b title="x">'&`), '&lt;b title=&quot;x&quot;&gt;&#39;&amp;');
    assert.equal(esc(undefined), '');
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
