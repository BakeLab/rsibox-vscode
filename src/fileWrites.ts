/** Write every byte even when the file system accepts only part of a chunk. */
export async function writeAll(
  chunk: Uint8Array,
  write: (remaining: Uint8Array) => Promise<number>,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const written = await write(chunk.subarray(offset));
    if (!Number.isInteger(written) || written <= 0 || written > chunk.byteLength - offset) {
      throw new Error('File write made no progress or returned an invalid byte count.');
    }
    offset += written;
  }
}
