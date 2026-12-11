import * as assert from 'node:assert/strict';
import { it } from 'node:test';
import { writeAll } from '../src/fileWrites';

it('preserves all bytes and their order when the file system performs short writes', async () => {
  const chunk = new Uint8Array([10, 20, 30, 40, 50]);
  const output: number[] = [];
  await writeAll(chunk, (remaining) => {
    const accepted = remaining.subarray(0, 2);
    output.push(...accepted);
    return Promise.resolve(accepted.length);
  });
  assert.deepEqual(output, [...chunk]);
});

it('rejects a stalled write instead of retrying forever', async () => {
  await assert.rejects(writeAll(new Uint8Array([1]), () => Promise.resolve(0)), /no progress/);
});
