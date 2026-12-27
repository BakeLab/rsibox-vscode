import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import * as vm from 'node:vm';
import { escapeHtml, parseCreateBoxInput, parseWebviewMessage } from '../src/webviewProtocol';

describe('escapeHtml', () => {
  it('escapes every HTML-significant character for element and attribute contexts', () => {
    assert.equal(
      escapeHtml(`<img src=x onerror="alert('1')">&`),
      '&lt;img src=x onerror=&quot;alert(&#39;1&#39;)&quot;&gt;&amp;',
    );
  });

  it('does not double-escape and handles nullish / numeric input', () => {
    assert.equal(escapeHtml('&amp;'), '&amp;amp;');
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(undefined), '');
    assert.equal(escapeHtml(42), '42');
  });

  it('is self-contained so it can be serialised into the webview script', () => {
    // Evaluate in an empty context: any reference to module scope would throw here.
    const rebuilt = vm.runInNewContext(`(${escapeHtml.toString()})`) as typeof escapeHtml;
    assert.equal(rebuilt(`"'<>&`), '&quot;&#39;&lt;&gt;&amp;');
  });
});

describe('parseWebviewMessage', () => {
  it('accepts every well-formed message type', () => {
    for (const type of ['ready', 'refresh', 'login', 'openPortal', 'switchProject', 'openSettings', 'showOutput']) {
      assert.deepEqual(parseWebviewMessage({ type }), { type });
    }
    for (const type of ['openDesktop', 'openWeb', 'connectJupyter', 'moreActions']) {
      assert.deepEqual(parseWebviewMessage({ type, boxId: 'sbx_1' }), { type, boxId: 'sbx_1' });
    }
    assert.deepEqual(parseWebviewMessage({ type: 'copyText', text: 'sbx_1', label: 'Box ID' }), {
      type: 'copyText',
      text: 'sbx_1',
      label: 'Box ID',
    });
    assert.deepEqual(parseWebviewMessage({ type: 'copyText', text: 'x' }), { type: 'copyText', text: 'x' });
  });

  it('drops extra fields instead of forwarding them', () => {
    assert.deepEqual(parseWebviewMessage({ type: 'refresh', evil: true }), { type: 'refresh' });
  });

  it('rejects malformed messages', () => {
    const bad: unknown[] = [
      null,
      undefined,
      'refresh',
      42,
      [],
      {},
      { type: 42 },
      { type: 'unknown' },
      { type: '__proto__' },
      { type: 'openDesktop' },
      { type: 'openDesktop', boxId: '' },
      { type: 'openDesktop', boxId: 7 },
      { type: 'openWeb', boxId: 'x'.repeat(129) },
      { type: 'moreActions', boxId: { toString: () => 'sbx' } },
      { type: 'copyText' },
      { type: 'copyText', text: '' },
      { type: 'copyText', text: 'x'.repeat(4097) },
      { type: 'copyText', text: 'ok', label: 3 },
      { type: 'createBox' },
      { type: 'createBox', payload: 'h100' },
      { type: 'createBox', payload: { cores: '8' } },
    ];
    for (const msg of bad) {
      assert.equal(parseWebviewMessage(msg), undefined, inspect(msg));
    }
  });
});

describe('parseCreateBoxInput', () => {
  it('accepts the payload the Control Center form posts', () => {
    assert.deepEqual(
      parseCreateBoxInput({
        name: '  dev-h100 ',
        cores: 8,
        memoryGiB: 32,
        diskGiB: 100,
        accelerator: 'h100',
        acceleratorCount: 2,
        life: '4h',
        network: 'gateway',
      }),
      {
        name: 'dev-h100',
        cores: 8,
        memoryGiB: 32,
        diskGiB: 100,
        accelerator: 'h100',
        acceleratorCount: 2,
        life: '4h',
        network: 'gateway',
      },
    );
    // JSON serialisation drops `undefined` fields; a CPU-only, unnamed payload is valid.
    assert.deepEqual(parseCreateBoxInput({ cores: 2, memoryGiB: 4, diskGiB: 50, life: '1h', network: 'none' }), {
      cores: 2,
      memoryGiB: 4,
      diskGiB: 50,
      life: '1h',
      network: 'none',
    });
    assert.deepEqual(parseCreateBoxInput({ name: '   ' }), {});
    // Unknown fields such as deprecated `region` are dropped rather than forwarded.
    assert.deepEqual(parseCreateBoxInput({ cores: 2, region: 'us-east-1' }), { cores: 2 });
  });

  it('rejects wrong types, non-finite numbers, and unexpected enum values', () => {
    const bad: unknown[] = [
      { cores: 0 },
      { cores: 1.5 },
      { cores: Number.NaN },
      { memoryGiB: Number.POSITIVE_INFINITY },
      { memoryGiB: -1 },
      { diskGiB: '50' },
      { accelerator: '' },
      { accelerator: 'h100; rm -rf /' },
      { acceleratorCount: 0 },
      { life: '4 hours' },
      { life: '' },
      { network: 'host' },
      { name: 42 },
    ];
    for (const payload of bad) {
      assert.equal(parseCreateBoxInput(payload), undefined, JSON.stringify(payload));
    }
  });
});
