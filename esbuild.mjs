import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sdkEntry = path.resolve(__dirname, 'third_party/rsibox_sdk/typescript/src/index.ts');

const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');
const buildTests = process.argv.includes('--tests');

/** @type {import('esbuild').BuildOptions} */
const shared = {
  bundle: true,
  external: ['vscode'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  sourcemap: true,
  alias: {
    '@rsibox/sdk': sdkEntry,
  },
  loader: {
    '.sh': 'text',
  },
  logLevel: 'info',
};

if (buildTests) {
  const testDir = path.resolve(__dirname, 'test');
  const entryPoints = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith('.test.ts'))
    .sort()
    .map((f) => path.join('test', f));

  fs.rmSync(path.resolve(__dirname, 'dist-test'), { recursive: true, force: true });
  await esbuild.build({
    ...shared,
    entryPoints,
    outdir: 'dist-test',
  });
} else {
  /** @type {import('esbuild').BuildOptions} */
  const options = {
    ...shared,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    minify,
  };

  if (watch) {
    const ctx = await esbuild.context(options);
    await ctx.watch();
    console.log('[esbuild] watching for changes...');
  } else {
    await esbuild.build(options);
  }
}
