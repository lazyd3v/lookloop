import type { ClipStream } from "./media-vm";

// The relay path (fallback and local mode). Sandbox file uploads accept byte arrays
// only: use fixed chunks, not a full source in memory. The control plane carries the
// bytes, so this path needs no egress at all.
const PART_BYTES = 16 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 4;

export async function* validatedSource(source: ClipStream) {
  let hasContent = false;
  for await (const chunk of source) {
    if (chunk.byteLength) {
      hasContent = true;
      yield chunk;
    }
  }
  if (!hasContent) throw new Error("The source clip is empty.");
}

async function* splitSource(source: ClipStream) {
  let part = Buffer.allocUnsafe(PART_BYTES);
  let used = 0;
  for await (const chunk of validatedSource(source)) {
    for (let offset = 0; offset < chunk.length; ) {
      const count = Math.min(PART_BYTES - used, chunk.length - offset);
      part.set(chunk.subarray(offset, offset + count), used);
      offset += count;
      used += count;
      if (used === PART_BYTES) {
        yield part;
        part = Buffer.allocUnsafe(PART_BYTES);
        used = 0;
      }
    }
  }
  if (used) yield part.subarray(0, used);
}

export async function stageSourceParts(file: string, source: ClipStream, writePart: (path: string, content: Buffer) => Promise<void>) {
  const parts: string[] = [];
  const batch: Promise<void>[] = [];
  // Each promise is handled immediately even if input reading fails before
  // its batch is awaited. Never stop the VM while writes are in flight.
  let failed = false;
  let cause: unknown;
  try {
    for await (const content of splitSource(source)) {
      const path = `${file}.part-${parts.length}`;
      parts.push(path);
      batch.push(
        writePart(path, content).catch(error => {
          failed = true;
          cause = error;
        }),
      );
      if (batch.length === UPLOAD_CONCURRENCY) {
        await Promise.all(batch.splice(0));
        if (failed) throw cause;
      }
    }
  } finally {
    await Promise.all(batch);
  }
  if (failed) throw cause;
  return parts;
}
