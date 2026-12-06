import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { produceReel } from "./helpers/produce-reel";

const exec = promisify(execFile);

// Opt in locally: staging the sparse input writes 5.2 GB to temp storage.
test("streams a synthetic MOV over 5 GB, then renders a vertical reel", {
  skip: process.env.LOOKLOOP_TEST_LARGE !== "1",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-large-test-"));
  try {
    const clips = ["a", "b", "c"].map(id => ({ id, name: id, pathname: `${id}.mov` }));
    for (const clip of clips) {
      await exec("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=purple:s=180x320:r=30",
        "-t",
        "5.5",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        join(dir, clip.pathname),
      ]);
    }
    // A valid, sparse QuickTime 'free' atom makes a large file without expensive encoding.
    const path = join(dir, clips[0]!.pathname);
    const targetSize = 5_200_000_000;
    const smallSize = (await stat(path)).size;
    const freeAtom = Buffer.alloc(16);
    freeAtom.writeUInt32BE(1);
    freeAtom.write("free", 4, "ascii");
    freeAtom.writeBigUInt64BE(BigInt(targetSize - smallSize), 8);
    const input = await open(path, "r+");
    try {
      await input.write(freeAtom, 0, freeAtom.length, smallSize);
      await input.truncate(targetSize);
    } finally {
      await input.close();
    }
    const { video } = await produceReel(
      clips,
      async clip => createReadStream(join(dir, clip.pathname), { highWaterMark: 512 * 1024 }),
      async prepared => {
        assert.equal(prepared[0]?.durationSec, 5.5);
        return {
          title: "Large input test",
          summary: "Three synthetic clips.",
          caption: "Synthetic footage.",
          decisions: ["Use all three inputs."],
          segments: prepared.map(clip => ({
            clipId: clip.id,
            startSec: 0.25,
            endSec: 5.25,
            overlay: "",
            reason: "Synthetic fixture.",
          })),
        };
      },
      "local",
    );
    assert.equal(video.toString("ascii", 4, 8), "ftyp");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stages bounded chunks in source order despite out-of-order uploads", async () => {
  const { stageSourceParts } = await import("../lib/pipeline/vm/source-parts");
  const { createHash } = await import("node:crypto");
  const originals = createHash("sha256");
  const staged = createHash("sha256");
  const paths: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const parts = await stageSourceParts(
    "source-0.mp4",
    (async function* () {
      for (let i = 0; i < 71; i++) {
        const chunk = Buffer.alloc(1024 * 1024 + i, i);
        originals.update(chunk);
        yield chunk;
      }
    })(),
    async (name, content) => {
      inFlight++;
      maxInFlight = Math.max(inFlight, maxInFlight);
      assert.ok(content.byteLength <= 16 * 1024 * 1024);
      paths.push(name);
      staged.update(content);
      await new Promise(resolve => setTimeout(resolve, 20 - paths.length));
      inFlight--;
    },
  );
  assert.equal(maxInFlight, 4);
  assert.equal(inFlight, 0);
  assert.deepEqual(parts, paths);
  assert.equal(parts.length, 5);
  assert.equal(staged.digest("hex"), originals.digest("hex"));
});
