import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { CODE_REMOTE_SCRIPT, JUPYTER_REMOTE_SCRIPT } from '../src/guestScripts';

// Shell scripts that are shipped inside the extension and executed in the Box via `sh -c`.
const SHELL_SCRIPTS: Record<string, string> = {
  'jupyter-bootstrap.sh': JUPYTER_REMOTE_SCRIPT,
};

// CI sets RSIBOX_REQUIRE_SHELLCHECK=1 so a missing shellcheck fails instead of skipping.
const requireShellcheck = process.env.RSIBOX_REQUIRE_SHELLCHECK === '1';
const hasShellcheck = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' }).status === 0;

function withScriptFile(name: string, body: string, fn: (file: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsibox-guest-'));
  const file = path.join(dir, name);
  try {
    fs.writeFileSync(file, body, { mode: 0o600 });
    fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('guest scripts', () => {
  for (const [name, body] of Object.entries(SHELL_SCRIPTS)) {
    it(`${name} parses with sh -n`, () => {
      withScriptFile(name, body, (file) => {
        const res = spawnSync('sh', ['-n', file], { encoding: 'utf8' });
        assert.equal(res.status, 0, `sh -n failed:\n${res.stderr}`);
      });
    });

    it(
      `${name} passes shellcheck`,
      { skip: !hasShellcheck && !requireShellcheck ? 'shellcheck not installed' : false },
      () => {
        assert.ok(hasShellcheck, 'shellcheck is required (RSIBOX_REQUIRE_SHELLCHECK=1) but not installed');
        withScriptFile(name, body, (file) => {
          const res = spawnSync('shellcheck', ['--shell=sh', '--severity=style', '--external-sources', file], {
            encoding: 'utf8',
          });
          assert.equal(res.status, 0, `shellcheck reported issues:\n${res.stdout}${res.stderr}`);
        });
      },
    );
  }

  it('CODE_REMOTE_SCRIPT compiles cleanly with python3 -m py_compile and handles KeyError', () => {
    assert.match(CODE_REMOTE_SCRIPT, /\bKeyError\b/);
    withScriptFile('code-remote.py', CODE_REMOTE_SCRIPT, (file) => {
      const res = spawnSync('python3', ['-m', 'py_compile', file], { encoding: 'utf8' });
      assert.equal(res.status, 0, `python3 -m py_compile failed:\n${res.stdout}${res.stderr}`);
    });
  });
});
