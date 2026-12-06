import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { produceReel, UnreadableClipError } from "../lib/pipeline/media";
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
        ...(i === 0 ? ["-f", "lavfi", "-i", "sine=frequency=700"] : []),
        "-t", "5.5", "-c:v", "libx264", "-threads", "1", join(dir, clip.pathname)]);
    }

    const load = async (clip: SourceClip) => createReadStream(join(dir, clip.pathname));
    const plan: ReelPlan = {
      title: "Test edit", summary: "Transitions between three clips.",
      decisions: ["Open with the view of the entire outfit."], caption: "Three looks.",
      segments: clips.map(({id}, i) => ({
        clipId: id, startSec: 0.25, endSec: 5.25,
        overlay: i === 0 ? "%{literal}: A'postrophe" : "", reason: "Test material.",
      })),
    };
    const { video: result, plan: samePlan } = await produceReel(clips, load, async prepared => {
      assert.deepEqual(prepared.map(c => c.id), clips.map(c => c.id));
      assert.throws(() => validatePlan({ ...plan, segments: plan.segments.map(s => ({ ...s, endSec: 6 })) }, prepared));
      assert.equal(prepared.length, 3);
      assert.equal(prepared[0].durationSec, 5.5);
      for (const [index, source] of prepared.entries()) {
        const parts = [];
        for await (const part of source.analysisParts()) parts.push(part);
        assert.equal(parts.length, 1);
        const [{ video, startSec }] = parts;
        assert.equal(startSec, 0);
        assert.ok(video.length > 0 && video.length <= 4_000_000);
        const proxy = join(dir, `proxy-${index}.mp4`);
        await writeFile(proxy, video);
        const info = JSON.parse((await exec("ffprobe", ["-v", "error", "-show_entries",
          "stream=codec_type,width,height,r_frame_rate:format=duration", "-of", "json", proxy])).stdout);
        assert.equal(info.streams[0].r_frame_rate, "8/1");
        assert.ok(info.streams[0].width <= 360 && info.streams[0].height <= 480);
        assert.equal(info.streams.some((stream: { codec_type: string }) => stream.codec_type === "audio"), index === 0);
        assert.ok(Math.abs(Number(info.format.duration) - 5.5) <= 0.125);
      }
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

test("analyzes a single source over two minutes in windows and renders a late cut", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-long-source-"));
  const path = join(dir, "long.mp4");
  const clip = { id: "long", name: "Long clip", pathname: path };
  try {
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=32x32:rate=2",
      "-t", "130", "-c:v", "libx264", "-threads", "1", path]);
    const { video } = await produceReel([clip], async () => createReadStream(path), async ([source]) => {
      assert.equal(source.durationSec, 130);
      const windows = [];
      for await (const { startSec, durationSec, video } of source.analysisParts()) {
        assert.ok(video.length > 0 && video.length <= 4_000_000);
        windows.push([startSec, durationSec]);
      }
      assert.deepEqual(windows, [[0, 65], [65, 65]]);
      return {
        title: "Short edit", summary: "One late cut.", caption: "Look", decisions: ["Use the closing shot."],
        segments: [{ clipId: clip.id, startSec: 126, endSec: 127, overlay: "", reason: "Closing shot." }],
      };
    }, "local");
    const output = join(dir, "reel.mp4");
    await writeFile(output, video);
    const duration = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", output]);
    assert.equal(Number(duration.stdout.trim()), 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("accepts a source above the old resolution cap and identifies a genuinely unreadable file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-hires-source-"));
  const path = join(dir, "large-frame.mp4");
  try {
    await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=purple:s=4096x2306:r=5",
      "-frames:v", "1", "-c:v", "libx264", "-threads", "1", path]);
    const source = { id: "hires", name: "Large frame", pathname: path };
    const load = async () => createReadStream(path);
    const result = await produceReel([source], load, async ([clip]) => {
      assert.equal(clip.width * clip.height, 4096 * 2306);
      assert.equal(clip.durationSec, 0.2);
      for await (const part of clip.analysisParts()) {
        const proxy = join(dir, "hires-proxy.mp4");
        await writeFile(proxy, part.video);
        const probe = await exec("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries",
          "stream=codec_name", "-of", "csv=p=0", proxy]);
        assert.equal(probe.stdout.trim(), "h264");
      }
      return {
        title: "Short edit", summary: "A brief shot.", caption: "Look", decisions: ["Use this shot."],
        segments: [{ clipId: clip.id, startSec: 0, endSec: 0.2, overlay: "", reason: "Clear shot." }],
      };
    }, "local");
    assert.equal(result.video.toString("ascii", 4, 8), "ftyp");
    await writeFile(path, "not a movie");
    await assert.rejects(() => produceReel([source], load, async () => result.plan, "local"),
      (error) => error instanceof UnreadableClipError && error.message.includes(source.name));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
