import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { analyzeSources, mixReel, renderReel } from "../lib/pipeline/media";
import { validatePlan, type ReelPlan, type SourceClip } from "../lib/pipeline/plan";
import { cutKey } from "../lib/pipeline/render";
import { produceReel } from "./helpers/produce-reel";
import { UnreadableClipError } from "../lib/pipeline/staging";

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
      await exec("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${i % 2 === 0 ? "320x180" : "180x320"}:rate=30`,
        ...(i === 0 ? ["-f", "lavfi", "-i", "sine=frequency=700"] : []),
        "-t",
        "5.5",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        join(dir, clip.pathname),
      ]);
    }

    const load = async (clip: SourceClip) => createReadStream(join(dir, clip.pathname));
    const plan: ReelPlan = {
      title: "Test edit",
      summary: "Transitions between three clips.",
      decisions: ["Open with the view of the entire outfit."],
      caption: "Three looks.",
      segments: clips.map(({ id }, i) => ({
        clipId: id,
        startSec: 0.25,
        endSec: 5.25,
        overlay: i === 0 ? "%{literal}: A'postrophe" : "",
        reason: "Test material.",
      })),
    };
    const { video: result, plan: samePlan } = await produceReel(
      clips,
      load,
      async prepared => {
        assert.deepEqual(
          prepared.map(c => c.id),
          clips.map(c => c.id),
        );
        assert.throws(() => validatePlan({ ...plan, segments: plan.segments.map(s => ({ ...s, endSec: 6 })) }, prepared));
        assert.equal(prepared.length, 3);
        assert.equal(prepared[0]?.durationSec, 5.5);
        for (const [index, source] of prepared.entries()) {
          const parts = [];
          for await (const part of source.analysisParts()) parts.push(part);
          assert.equal(parts.length, 1);
          const [part] = parts;
          assert.ok(part);
          const { video, startSec } = part;
          assert.equal(startSec, 0);
          assert.ok(video.length > 0 && video.length <= 4_000_000);
          const proxy = join(dir, `proxy-${index}.mp4`);
          await writeFile(proxy, video);
          const info = JSON.parse(
            (
              await exec("ffprobe", [
                "-v",
                "error",
                "-show_entries",
                "stream=codec_type,width,height,r_frame_rate:format=duration",
                "-of",
                "json",
                proxy,
              ])
            ).stdout,
          );
          assert.equal(info.streams[0].r_frame_rate, "8/1");
          assert.ok(info.streams[0].width <= 360 && info.streams[0].height <= 480);
          assert.equal(
            info.streams.some((stream: { codec_type: string }) => stream.codec_type === "audio"),
            index === 0,
          );
          assert.ok(Math.abs(Number(info.format.duration) - 5.5) <= 0.125);
        }
        return plan;
      },
      "local",
    );
    assert.deepEqual(samePlan, plan);
    assert.ok(result.indexOf("moov") < result.indexOf("mdat"), "faststart metadata precedes media payload");
    const output = join(dir, "reel.mp4");
    await writeFile(output, result);
    const probe = JSON.parse(
      (
        await exec("ffprobe", [
          "-v",
          "error",
          "-show_entries",
          "stream=codec_name,width,height,pix_fmt:format=duration",
          "-of",
          "json",
          output,
        ])
      ).stdout,
    );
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
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=32x32:rate=2",
      "-t",
      "130",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      path,
    ]);
    const { video } = await produceReel(
      [clip],
      async () => createReadStream(path),
      async ([source]) => {
        assert.ok(source);
        assert.equal(source.durationSec, 130);
        const windows = [];
        for await (const { startSec, durationSec, video } of source.analysisParts()) {
          assert.ok(video.length > 0 && video.length <= 4_000_000);
          windows.push([startSec, durationSec]);
        }
        assert.deepEqual(windows, [
          [0, 65],
          [65, 65],
        ]);
        return {
          title: "Short edit",
          summary: "One late cut.",
          caption: "Look",
          decisions: ["Use the closing shot."],
          segments: [{ clipId: clip.id, startSec: 126, endSec: 127, overlay: "", reason: "Closing shot." }],
        };
      },
      "local",
    );
    const output = join(dir, "reel.mp4");
    await writeFile(output, video);
    const duration = await exec("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      output,
    ]);
    assert.equal(Number(duration.stdout.trim()), 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("accepts a source above the old resolution cap and identifies a genuinely unreadable file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-hires-source-"));
  const path = join(dir, "large-frame.mp4");
  try {
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=purple:s=4096x2306:r=5",
      "-frames:v",
      "1",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      path,
    ]);
    const source = { id: "hires", name: "Large frame", pathname: path };
    const load = async () => createReadStream(path);
    const result = await produceReel(
      [source],
      load,
      async ([clip]) => {
        assert.ok(clip);
        assert.equal(clip.width * clip.height, 4096 * 2306);
        assert.equal(clip.durationSec, 0.2);
        for await (const part of clip.analysisParts()) {
          const proxy = join(dir, "hires-proxy.mp4");
          await writeFile(proxy, part.video);
          const probe = await exec("ffprobe", [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "csv=p=0",
            proxy,
          ]);
          assert.equal(probe.stdout.trim(), "h264");
        }
        return {
          title: "Short edit",
          summary: "A brief shot.",
          caption: "Look",
          decisions: ["Use this shot."],
          segments: [{ clipId: clip.id, startSec: 0, endSec: 0.2, overlay: "", reason: "Clear shot." }],
        };
      },
      "local",
    );
    assert.equal(result.video.toString("ascii", 4, 8), "ftyp");
    await writeFile(path, "not a movie");
    await assert.rejects(
      () => produceReel([source], load, async () => result.plan, "local"),
      error => error instanceof UnreadableClipError && error.message.includes(source.name),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a project workspace stages each original once and keeps concurrent operations apart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-warm-"));
  const workspace = randomUUID();
  const workspaceDir = join(tmpdir(), "lookloop-media", createHash("sha256").update(workspace).digest("hex").slice(0, 32));
  try {
    const clips = ["a", "b"].map(id => ({ id, name: `${id}.mp4`, pathname: join(dir, `${id}.mp4`), size: 0 }));
    for (const clip of clips) {
      await exec("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=180x320:rate=30",
        "-t",
        "4",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        clip.pathname,
      ]);
      clip.size = (await stat(clip.pathname)).size;
    }
    const loaded: string[] = [];
    const load = async (clip: { id: string; pathname: string }) => {
      loaded.push(clip.id);
      return createReadStream(clip.pathname);
    };
    const durations = (prepared: { durationSec: number }[]) => prepared.map(clip => clip.durationSec);

    assert.deepEqual(await analyzeSources(clips, load, async prepared => durations(prepared), "local", { workspace }), [4, 4]);
    assert.deepEqual(loaded, ["a", "b"]);
    assert.deepEqual(await analyzeSources(clips, load, async prepared => durations(prepared), "local", { workspace }), [4, 4]);
    assert.deepEqual(loaded, ["a", "b"], "a second analysis reuses the staged originals");

    const plan = (overlay: string): ReelPlan => ({
      title: "Warm",
      summary: "Reuses staged clips.",
      decisions: ["Alternate the clips."],
      caption: "",
      segments: [0, 1, 2, 3].map(i => ({
        clipId: clips[i % 2]!.id,
        startSec: i * 0.5,
        endSec: i * 0.5 + 0.5,
        overlay: i ? "" : overlay,
        reason: "Test.",
      })),
    });
    const [first, second] = await Promise.all([
      renderReel(clips, plan("First"), load, "local", { workspace }).then(reel => reel.video),
      renderReel(clips, plan("Second"), load, "local", { workspace }).then(reel => reel.video),
    ]);
    assert.deepEqual(loaded, ["a", "b"], "renders reuse the staged originals");
    for (const video of [first, second]) {
      const output = join(dir, "reel.mp4");
      await writeFile(output, video);
      const duration = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", output]);
      assert.ok(Math.abs(Number(duration.stdout.trim()) - 2) < 0.05);
    }
    assert.notDeepEqual(first, second, "each render used its own overlay files");
    assert.deepEqual((await readdir(workspaceDir)).sort(), ["sources"], "work directories are removed");

    // A staged copy that does not match the upload size is replaced.
    const [aSource] = (await readdir(join(workspaceDir, "sources")))
      .filter(name => name.endsWith(".media"))
      .map(name => join(workspaceDir, "sources", name));
    assert.ok(aSource, "a staged source exists");
    await writeFile(aSource, "truncated");
    await analyzeSources(clips, load, async prepared => durations(prepared), "local", { workspace });
    assert.equal(loaded.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(workspaceDir, { recursive: true, force: true });
  }
});

test("FFmpeg reports live progress for analysis proxies and shot cuts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-progress-"));
  try {
    const clip = { id: "a", name: "a.mp4", pathname: join(dir, "a.mp4") };
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x568:rate=30",
      "-t",
      "12",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      clip.pathname,
    ]);
    const load = async () => createReadStream(clip.pathname);

    const encoded: number[] = [];
    await analyzeSources(
      [clip],
      load,
      async ([prepared]) => {
        assert.ok(prepared);
        for await (const part of prepared.analysisParts(seconds => encoded.push(seconds))) assert.ok(part.video.length > 0);
      },
      "local",
    );
    assert.ok(encoded.length >= 2, "reports during the encode, not only at the end");
    assert.ok(
      encoded.every((s, i) => s >= (encoded[i - 1] ?? 0)),
      "never goes backwards",
    );
    assert.equal(encoded.at(-1), 12);

    const percents: number[] = [];
    await renderReel(
      [clip],
      {
        title: "Progress",
        summary: "Two shots.",
        decisions: ["Two halves."],
        caption: "",
        segments: [0, 6].map(startSec => ({ clipId: "a", startSec, endSec: startSec + 5, overlay: "", reason: "Test." })),
      },
      load,
      "local",
      {
        progress: (_step, percent) => {
          if (percent !== undefined) percents.push(percent);
        },
      },
    );
    assert.equal(percents[0], 5);
    assert.ok(
      percents.some(p => p > 5 && p < 95),
      "moves while shots are being cut",
    );
    assert.ok(Math.abs(percents.at(-1)! - 95) < 1e-9);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("FFmpeg mixes a chosen soundtrack under the cut, looped and trimmed to the reel", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-music-"));
  try {
    const clip = { id: "a", name: "a.mp4", pathname: join(dir, "a.mp4") };
    // Source audio must not reach the render; only the soundtrack does.
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=180x320:rate=30",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=300",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      clip.pathname,
    ]);
    const track = join(dir, "track.mp3");
    // Shorter than the reel once its first second is skipped, so it has to loop.
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=44100",
      "-t",
      "3",
      "-c:a",
      "libmp3lame",
      track,
    ]);
    const segments = [0, 2, 4].map(startSec => ({ clipId: "a", startSec, endSec: startSec + 1.5, overlay: "", reason: "Test." }));
    const soundtrack = { data: await readFile(track), extension: "mp3" as const, startSec: 1 };
    const { video, cut } = await renderReel(
      [clip],
      { title: "Music", summary: "Three shots.", decisions: ["Test."], caption: "", segments },
      async () => createReadStream(clip.pathname),
      "local",
      { soundtrack },
    );
    const output = join(dir, "reel.mp4");
    await writeFile(output, video);
    const info = JSON.parse(
      (await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,duration,channels", "-of", "json", output]))
        .stdout,
    ) as { streams: { codec_type: string; codec_name: string; duration: string; channels?: number }[] };
    const audioStreams = info.streams.filter(s => s.codec_type === "audio");
    const videoStream = info.streams.find(s => s.codec_type === "video")!;
    assert.equal(audioStreams.length, 1);
    const [audio] = audioStreams;
    assert.ok(audio);
    assert.equal(audio.codec_name, "aac");
    assert.equal(audio.channels, 2);
    assert.ok(Math.abs(Number(videoStream.duration) - 4.5) < 0.05, `video ${videoStream.duration}`);
    assert.ok(Math.abs(Number(audio.duration) - 4.5) < 0.1, `audio ${audio.duration}`);
    // The soundtrack (880 Hz) plays through the middle of the reel, after the 2 s track loops.
    const middle = await exec("ffmpeg", [
      "-v",
      "info",
      "-ss",
      "2.5",
      "-t",
      "0.5",
      "-i",
      output,
      "-map",
      "0:a",
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ]);
    const meanDb = Number(/mean_volume: (-?[\d.]+) dB/.exec(middle.stderr)?.[1]);
    assert.ok(meanDb > -30, `audible in the middle (${meanDb} dB)`);
    // ...and fades out at the end.
    const end = await exec("ffmpeg", ["-v", "info", "-ss", "4.35", "-i", output, "-map", "0:a", "-af", "volumedetect", "-f", "null", "-"]);
    assert.ok(Number(/mean_volume: (-?[\d.]+) dB/.exec(end.stderr)?.[1]) < meanDb - 6, "fades out");

    // The cut comes back without sound, and gets the same soundtrack again with no source footage at all.
    assert.ok(cut);
    const cutFile = join(dir, "cut.mp4");
    await writeFile(cutFile, cut);
    const cutStreams = (
      await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", cutFile])
    ).stdout.trim();
    assert.equal(cutStreams, "video");
    await rm(clip.pathname);
    const remixed = join(dir, "remixed.mp4");
    await writeFile(remixed, await mixReel(cut, soundtrack, "local"));
    const pictures = async (file: string) =>
      (await exec("ffmpeg", ["-v", "error", "-i", file, "-map", "0:v", "-c", "copy", "-f", "md5", "-"])).stdout;
    assert.equal(await pictures(remixed), await pictures(output), "the pictures are not encoded again");
    assert.equal(await pictures(remixed), await pictures(cutFile));
    const remixedAudio = (
      await exec("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "a",
        "-show_entries",
        "stream=codec_name,duration",
        "-of",
        "csv=p=0",
        remixed,
      ])
    ).stdout
      .trim()
      .split(",");
    assert.equal(remixedAudio[0], "aac");
    assert.ok(Math.abs(Number(remixedAudio[1]) - 4.5) < 0.1, `audio ${remixedAudio[1]}`);

    // The key names the pictures only: same shots, same key; any other shot, clip or upload, another key.
    const key = cutKey(segments, [clip]);
    assert.match(key ?? "", /^[0-9a-f]{64}$/);
    assert.equal(
      cutKey(
        segments.map(segment => ({ ...segment, reason: "Other words." })),
        [clip],
      ),
      key,
    );
    assert.notEqual(
      cutKey(
        segments.map((segment, i) => (i ? segment : { ...segment, endSec: 1.4 })),
        [clip],
      ),
      key,
    );
    assert.notEqual(cutKey([...segments].reverse(), [clip]), key);
    assert.notEqual(cutKey(segments, [{ ...clip, pathname: "clips/another-upload.mp4" }]), key);
    assert.equal(cutKey(segments, []), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
