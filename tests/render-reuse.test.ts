import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

test("render_edit reuses a stored cut when only the music changes, without the source footage", async () => {
  const data = await mkdtemp(join(tmpdir(), "lookloop-reuse-"));
  const projectId = randomUUID();
  const workspaceDir = join(tmpdir(), "lookloop-media", createHash("sha256").update(projectId).digest("hex").slice(0, 32));
  // Storage reads its location when first imported.
  Object.assign(process.env, { LOOKLOOP_LOCAL_DATA: data, LOOKLOOP_LOCAL_FFMPEG: "1" });
  delete process.env.BLOB_READ_WRITE_TOKEN;
  const { renderEdit } = await import("../lib/studio/render");
  const { emptyProject, loadProject, saveProject } = await import("../lib/studio/project");
  const { cutPath, musicPath, reelPath } = await import("../lib/server/media-paths");
  try {
    const clip = { id: randomUUID(), name: "take.mp4", size: 1, pathname: "" };
    clip.pathname = `clips/${clip.id}.mp4`;
    const trackId = randomUUID();
    await mkdir(join(data, "clips"), { recursive: true });
    await mkdir(join(data, "music"), { recursive: true });
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=180x320:rate=30",
      "-t",
      "6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      join(data, clip.pathname),
    ]);
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:sample_rate=44100",
      "-t",
      "8",
      "-c:a",
      "libmp3lame",
      join(data, musicPath(trackId)),
    ]);
    clip.size = (await readFile(join(data, clip.pathname))).length;
    const project = emptyProject(projectId);
    project.clips.push({ ...clip, addedAt: Date.now() });
    project.analysis[clip.id] = {
      clipId: clip.id,
      durationSec: 6,
      width: 180,
      height: 320,
      description: "Test.",
      shotType: "other",
      moments: [],
      usableWindows: [{ startSec: 0, endSec: 6 }],
      avoidWindows: [],
      audio: { kind: "uncertain", summary: "" },
      name: clip.name,
      model: "synthetic",
    } as (typeof project.analysis)[string];
    project.soundtrack = { trackId, title: "Track", artist: "Artist", moods: [], genres: [], chosenAt: Date.now() };
    await saveProject(project);

    type Result = { status: "done"; renderId: string; reusedCut: boolean; music: string };
    const render = async (input: Parameters<typeof renderEdit>[1]) => {
      const steps: string[] = [];
      let result: Result | undefined;
      for await (const update of renderEdit(projectId, input)) {
        if (update.status === "running") steps.push(update.step);
        else result = update;
      }
      assert.ok(result);
      return { ...result, steps };
    };
    const streams = async (renderId: string) =>
      (
        await exec("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", join(data, reelPath(renderId))])
      ).stdout
        .trim()
        .split("\n")
        .sort();
    const pictures = async (file: string) =>
      (await exec("ffmpeg", ["-v", "error", "-i", join(data, file), "-map", "0:v", "-c", "copy", "-f", "md5", "-"])).stdout;
    const segments = [0, 2, 4].map(startSec => ({ clipId: clip.id, startSec, endSec: startSec + 1, reason: "Test." }));

    const first = await render({ title: "With music", summary: "Three shots.", segments });
    assert.equal(first.reusedCut, false);
    assert.deepEqual(await streams(first.renderId), ["audio", "video"]);
    const { cutKey } = await import("../lib/pipeline/render");
    const key = cutKey(
      segments.map(segment => ({ ...segment, overlay: "" })),
      [clip],
    );
    assert.ok(key);
    assert.equal(await pictures(cutPath(key)), await pictures(reelPath(first.renderId)), "the cut is stored beside a render with music");

    // From here on the footage is gone, from storage and from the editor's disk.
    await rm(join(data, clip.pathname));
    await rm(join(workspaceDir, "sources"), { recursive: true });

    const silent = await render({ title: "No music", summary: "Same cut.", fromRenderId: first.renderId, music: false });
    assert.equal(silent.reusedCut, true);
    assert.deepEqual(await streams(silent.renderId), ["video"]);
    assert.ok(!silent.steps.some(step => /Cutting|Starting the video processor/.test(step)), "dropping the music needs no video processor");

    // The same shots typed out again are recognized too.
    const again = await render({ title: "Music again", summary: "Same cut.", segments, musicStartSec: 2 });
    assert.equal(again.reusedCut, true);
    assert.deepEqual(await streams(again.renderId), ["audio", "video"]);
    assert.ok(!again.steps.some(step => /Cutting/.test(step)));
    assert.equal(await pictures(reelPath(again.renderId)), await pictures(reelPath(first.renderId)));

    const saved = await loadProject(projectId);
    assert.deepEqual(
      saved?.renders.map(r => [r.segments.length, r.music?.startSec]),
      [
        [3, 0],
        [3, undefined],
        [3, 2],
      ],
    );
    assert.equal(saved?.renders[1]?.decisions.length, 0);

    await assert.rejects(async () => {
      await render({ title: "x", summary: "x", fromRenderId: randomUUID() });
    }, /Unknown fromRenderId/);
    await assert.rejects(async () => {
      await render({ title: "x", summary: "x", fromRenderId: first.renderId, segments });
    }, /not both/);
    await assert.rejects(async () => {
      await render({ title: "x", summary: "x" });
    }, /segments/);
    // A different cut still needs the footage.
    await assert.rejects(async () => {
      await render({ title: "x", summary: "x", segments: segments.slice(0, 2) });
    });
  } finally {
    await rm(data, { recursive: true, force: true });
    await rm(workspaceDir, { recursive: true, force: true });
  }
});
