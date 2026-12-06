import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clipPath, readDraft, sameFile, saveDraft, type DraftClip } from "../lib/client/clip-draft";
import { formatVideoSize } from "../lib/server/media-paths";

const clip: DraftClip = { id: "4ba414ac-5514-436a-88ca-3d27943b4aa9", name: "Outfit.MOV", size: 10, lastModified: 5, uploaded: false };
function memory() {
  const entries = new Map<string, string>();
  return {
    getItem: (k: string) => entries.get(k) ?? null,
    setItem: (k: string, v: string) => {
      entries.set(k, v);
    },
  };
}

test("restores a partial draft across sessions without putting video bytes or URLs in local storage", () => {
  const storage = memory();
  const jobId = "6e802c0d-5b20-4b3c-80d0-7ef10e5c8b59";
  const saved = { ...clip, uploaded: true, url: "https://example.invalid", file: new File(["private"], clip.name) };
  assert(saveDraft(storage, { clips: [saved], jobId }));
  assert.deepEqual(readDraft(storage), { clips: [{ ...clip, uploaded: true }], jobId });
  assert.equal(clipPath(clip), "clips/4ba414ac-5514-436a-88ca-3d27943b4aa9.mov");
  assert(sameFile(clip, { name: clip.name, size: clip.size, lastModified: clip.lastModified }));
  assert(!sameFile(clip, { name: clip.name, size: clip.size, lastModified: clip.lastModified + 1 }));
});

test("restores more than six clips and sizes over 5 GB while distrusting invalid handles", () => {
  const storage = memory();
  const clips = Array.from({ length: 8 }, (_, i) => ({
    ...clip,
    id: `4ba414ac-5514-436a-88ca-${String(i).padStart(12, "0")}`,
    size: 6_000_000_000 + i,
  }));
  assert(saveDraft(storage, { clips, jobId: null }));
  assert.deepEqual(readDraft(storage).clips, clips);
  assert(!saveDraft(storage, { clips: [clip, clip], jobId: null }));
  assert(!saveDraft(storage, { clips: [{ ...clip, size: 0 }], jobId: null }));
  assert(!saveDraft(storage, { clips: [{ ...clip, id: "../../private" }], jobId: null }));
  storage.setItem("lookloop-draft-v1", "not JSON");
  assert.deepEqual(readDraft(storage), { clips: [], jobId: null });
});

test("formats large clip sizes without capping their displayed value", () => {
  assert.equal(formatVideoSize(250_000_000), "250.0 MB");
  assert.equal(formatVideoSize(2_500_000_000), "2.5 GB");
  assert.equal(formatVideoSize(12_000_000_000), "12 GB");
});

test("local objects become visible only after successful upload and are reusable without rewriting", async () => {
  const data = await mkdtemp(join(tmpdir(), "lookloop-upload-check-"));
  const previous = process.env.LOOKLOOP_LOCAL_DATA;
  process.env.LOOKLOOP_LOCAL_DATA = data;
  try {
    const { storedObjectSize, writeLocalUpload } = await import("../lib/server/storage");
    const path = clipPath(clip);
    const request = (bytes: number[]) => new Blob([new Uint8Array(bytes)]).stream();
    assert.equal(await storedObjectSize(path), null);
    assert.equal(await writeLocalUpload(path, request([])), "empty");
    assert.equal(await storedObjectSize(path), null);
    assert.equal(await writeLocalUpload(path, request([1, 2, 3])), "uploaded");
    assert.equal(await storedObjectSize(path), 3);
    assert.equal(await writeLocalUpload(path, request([9, 9, 9])), "uploaded");
    assert.deepEqual(await readFile(join(data, path)), Buffer.from([1, 2, 3]));
  } finally {
    if (previous === undefined) delete process.env.LOOKLOOP_LOCAL_DATA;
    else process.env.LOOKLOOP_LOCAL_DATA = previous;
    await rm(data, { recursive: true, force: true });
  }
});
