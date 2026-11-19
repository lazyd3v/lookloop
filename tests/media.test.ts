import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { produceReel, sampleSources } from "../lib/pipeline/media";
import { validatePlan, type ReelPlan, type SourceClip } from "../lib/pipeline/plan";

const exec = promisify(execFile);

test("FFmpeg analyzes mixed-aspect footage and renders a 15s seekable vertical reel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-test-"));
  try {
    const clips: SourceClip[] = [
      { id: "a", name: "Outfit", pathname: "outfit.mp4" },
      { id: "b", name: "Detail", pathname: "detail.mov" },
      { id: "c", name: "Walking", pathname: "walking.mp4" },
    ];
    for (const [i, clip] of clips.entries()) {
      await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
        `testsrc2=size=${i % 2 === 0 ? "320x180" : "180x320"}:rate=30`,
        "-t", "5.5", "-c:v", "libx264", "-threads", "1", join(dir, clip.pathname)]);
    }

    const load = (clip: SourceClip) => readFile(join(dir, clip.pathname));
    const prepared = await sampleSources(clips, load, "local");
    assert.equal(prepared.length, 3);
    assert.equal(prepared[0].durationSec, 5.5);
    for (const source of prepared) {
      assert.equal(source.samples.length, 3);
      assert.ok(source.samples.every(s => s.image.subarray(0, 2).equals(Buffer.from([255, 216]))));
    }

    const plan: ReelPlan = {
      title: "Test edit", summary: "Transitions between three clips.",
      decisions: ["Open with the view of the entire outfit."], caption: "Three looks.",
      segments: clips.map(({id}, i) => ({
        clipId: id, startSec: 0.25, endSec: 5.25,
        overlay: i === 0 ? "%{literal}: A'postrophe" : "", reason: "Test material.",
      })),
    };
    assert.throws(() => validatePlan({ ...plan, segments: plan.segments.map(s => ({ ...s, endSec: 6 })) }, prepared));
    assert.throws(() => validatePlan({ ...plan, segments: plan.segments.map(s => ({ ...s, endSec: 1 })) }, prepared));
    const { video: result, plan: samePlan } = await produceReel(clips, load, async staged => {
      assert.deepEqual(staged.map(c => c.id), clips.map(c => c.id));
      return plan;
    }, "local");
    assert.deepEqual(samePlan, plan);
    assert.ok(result.indexOf("moov") < result.indexOf("mdat"), "faststart metadata precedes media payload");
    const output = join(dir, "reel.mp4");
    await writeFile(output, result);
    const probe = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,width,height,pix_fmt:format=duration", "-of", "json", output])).stdout);
    assert.deepEqual(probe.streams, [{ codec_name: "h264", width: 720, height: 1280, pix_fmt: "yuv420p" }]);
    assert.ok(Math.abs(Number(probe.format.duration) - 15) < 0.05);
    await exec("ffmpeg", ["-v", "error", "-ss", "12", "-i", output, "-frames:v", "1", "-f", "null", "-"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
