import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { prepareAnalysis } from "../lib/pipeline/analysis-proxies";
import { stageClips, UnreadableClipError, type MediaSource } from "../lib/pipeline/staging";
import { localVM } from "../lib/pipeline/vm/local";
import { CommandFailedError, type MediaVM } from "../lib/pipeline/vm/media-vm";

const exec = promisify(execFile);

/** A local VM in a fresh directory with one short staged-ready clip. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-robust-"));
  const vmDir = join(dir, "vm");
  await mkdir(join(vmDir, "sources"), { recursive: true });
  await mkdir(join(vmDir, "work"));
  const path = join(dir, "clip.mp4");
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=10", "-t", "1", "-c:v", "libx264", path]);
  const clip: MediaSource = { id: "a", name: "Clip A", pathname: path };
  const load = async () => createReadStream(path);
  return { dir, vm: localVM(vmDir, true), clip, load };
}

/** `vm` with `run` replaced for one program. */
const overrideRun = (vm: MediaVM, program: string, run: MediaVM["run"]): MediaVM => ({
  ...vm,
  run: (p, args, onStdout) => (p === program ? run(p, args, onStdout) : vm.run(p, args, onStdout)),
});

test("the local VM tells a non-zero exit apart from a command that could not run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-robust-vm-"));
  try {
    const vm = localVM(dir, true);
    for (const onStdout of [undefined, () => {}]) {
      await assert.rejects(
        vm.run("sh", ["-c", "echo bad input >&2; exit 3"], onStdout),
        error => error instanceof CommandFailedError && error.exitCode === 3 && error.message.includes("bad input"),
      );
    }
    await assert.rejects(vm.run("lookloop-no-such-program", []), error => !(error instanceof CommandFailedError));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("staging reports an unreadable clip only when ffprobe rejects it", async () => {
  const { dir, vm, clip, load } = await fixture();
  try {
    const outage = new Error("sandbox connection reset");
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => {
          throw outage;
        }),
        [clip],
        load,
      ),
      error => error === outage,
      "a VM failure is passed on, not blamed on the clip",
    );
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => {
          throw new CommandFailedError("ffprobe", 1);
        }),
        [clip],
        load,
      ),
      error => error instanceof UnreadableClipError && error.message.includes(clip.name),
    );
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => "not json"),
        [clip],
        load,
      ),
      UnreadableClipError,
    );
    assert.equal((await stageClips(vm, [clip], load)).metadata[0]?.durationSec, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("analysis proxies blame the clip only for an ffmpeg rejection, and survive a failed cleanup", async () => {
  const { dir, vm, clip, load } = await fixture();
  try {
    const staged = await stageClips(vm, [clip], load);
    const firstPart = async (on: MediaVM) => {
      const [prepared] = prepareAnalysis(on, staged, "work");
      assert.ok(prepared);
      for await (const part of prepared.analysisParts()) return part;
      throw new Error("no part");
    };

    // The proxy was made and read: a failing `rm` must not throw it away.
    const part = await firstPart(
      overrideRun(vm, "rm", async () => {
        throw new Error("sandbox connection reset");
      }),
    );
    assert.ok(part.video.length > 0);

    const readFailure = new Error("sandbox read timed out");
    await assert.rejects(
      firstPart({
        ...vm,
        read: async () => {
          throw readFailure;
        },
      }),
      error => error === readFailure,
    );
    const outage = new Error("sandbox connection reset");
    await assert.rejects(
      firstPart(
        overrideRun(vm, "ffmpeg", async () => {
          throw outage;
        }),
      ),
      error => error === outage,
    );
    await assert.rejects(
      firstPart(
        overrideRun(vm, "ffmpeg", async () => {
          throw new CommandFailedError("ffmpeg", 1);
        }),
      ),
      UnreadableClipError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
