// The public media operations. Each opens a media VM, works in its own
// directory there, and releases the VM when done.
import { randomUUID } from "node:crypto";
import { prepareAnalysis, type PreparedClip } from "./analysis-proxies";
import { inputFlags, parseNumber } from "./ffmpeg";
import { validatePlan, type ReelPlan, type SourceClip } from "./plan";
import { CUT_FILE, mixSoundtrack, renderStage, type RenderedReel, type Soundtrack } from "./render";
import { SOURCES_DIR, stageClips, type LoadSource, type MediaOptions, type MediaSource } from "./staging";
import { noProgress, noStageLog, timed, type StageLog } from "./timing";
import { openLocalVM } from "./vm/local";
import type { MediaMode, MediaVM } from "./vm/media-vm";
import { openSandboxVM } from "./vm/sandbox";

type Mode = MediaMode;

/**
 * Opens a media VM. With a `workspace` key (the project id), a sandbox is
 * reused across operations so the originals are copied in only once.
 */
async function openMediaVM(mode: Mode, workspace?: string): Promise<MediaVM> {
  return mode === "local" ? openLocalVM(workspace) : openSandboxVM(workspace);
}

// Longer than any operation can run, so a live work directory is never removed.
const STALE_WORK_MINUTES = 120;

/**
 * Runs one operation in its own work directory, so operations sharing a warm
 * VM never touch each other's files. Staged originals live outside it.
 */
async function withMedia<T>(
  mode: Mode,
  workspace: string | undefined,
  log: StageLog,
  fn: (vm: MediaVM, workDir: string) => Promise<T>,
): Promise<T> {
  const vm = await timed(
    log,
    "sandbox-ready",
    () => openMediaVM(mode, workspace),
    vm => ({ kind: vm.kind }),
  );
  const workDir = `work-${randomUUID()}`;
  try {
    // A persistent disk keeps whatever an interrupted operation left behind.
    if (workspace) {
      await vm
        .run("find", [".", "-maxdepth", "1", "-name", "work-*", "-mmin", `+${STALE_WORK_MINUTES}`, "-exec", "rm", "-rf", "--", "{}", "+"])
        .catch(() => undefined);
    }
    await vm.run("mkdir", ["-p", SOURCES_DIR, workDir]);
    return await fn(vm, workDir);
  } finally {
    if (workspace) await vm.run("rm", ["-rf", "--", workDir]).catch(() => undefined);
    await vm.release().catch(() => undefined);
  }
}

/**
 * Stages the sources once and keeps the media VM alive while `analyze` pulls
 * analysis proxies on demand (long clips are split into windows lazily).
 */
export async function analyzeSources<T>(
  clips: MediaSource[],
  load: LoadSource,
  analyze: (prepared: PreparedClip[]) => Promise<T>,
  mode: Mode = "sandbox",
  { progress = noProgress, workspace, direct, log = noStageLog }: MediaOptions = {},
): Promise<T> {
  progress("Starting the video processor");
  return withMedia(mode, workspace, log, async (vm, workDir) =>
    analyze(prepareAnalysis(vm, await stageClips(vm, clips, load, { progress, direct, log }), workDir, progress, log)),
  );
}

export async function renderReel(
  clips: MediaSource[],
  plan: ReelPlan,
  load: LoadSource,
  mode: Mode = "sandbox",
  { progress = noProgress, workspace, direct, log = noStageLog, soundtrack }: MediaOptions & { soundtrack?: Soundtrack } = {},
): Promise<RenderedReel> {
  progress("Starting the video processor");
  return withMedia(mode, workspace, log, async (vm, workDir) =>
    renderStage(vm, await stageClips(vm, clips, load, { progress, direct, log }), workDir, plan, progress, log, soundtrack),
  );
}

/**
 * Lays a soundtrack under a cut made earlier, without the source footage:
 * nothing is staged or re-encoded, so it takes seconds.
 */
export async function mixReel(
  cut: Buffer,
  soundtrack: Soundtrack,
  mode: Mode = "sandbox",
  { progress = noProgress, workspace, log = noStageLog }: Pick<MediaOptions, "progress" | "workspace" | "log"> = {},
): Promise<Buffer> {
  progress("Starting the video processor");
  return withMedia(mode, workspace, log, async (vm, workDir) => {
    await vm.write(`${workDir}/${CUT_FILE}`, cut);
    const durationSec = parseNumber(
      (
        await vm.run("ffprobe", [
          "-v",
          "error",
          ...inputFlags,
          "-show_entries",
          "format=duration",
          "-of",
          "csv=p=0",
          `${workDir}/${CUT_FILE}`,
        ])
      ).trim(),
    );
    if (!durationSec) throw new Error("The stored cut could not be read.");
    progress("Adding the soundtrack", 60);
    await timed(log, "music", () => mixSoundtrack(vm, workDir, CUT_FILE, "reel.mp4", durationSec, soundtrack), { reused: true });
    return vm.read(`${workDir}/reel.mp4`);
  });
}

// Keep media in a single short-lived sandbox instead of retransferring it between phases.
export async function produceReel(
  clips: SourceClip[],
  load: LoadSource,
  createPlan: (prepared: PreparedClip[]) => Promise<ReelPlan>,
  mode: Mode = "sandbox",
): Promise<{ plan: ReelPlan; video: Buffer }> {
  return withMedia(mode, undefined, noStageLog, async (vm, workDir) => {
    const staged = await stageClips(vm, clips, load);
    const plan = validatePlan(await createPlan(prepareAnalysis(vm, staged, workDir)), staged.metadata);
    return { plan, video: (await renderStage(vm, staged, workDir, plan)).video };
  });
}
