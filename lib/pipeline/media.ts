import { randomUUID } from "node:crypto";
import { ffFlags, ffmpegTracked, inputFlags, parseNumber } from "./ffmpeg";
import { validatePlan, type ClipMetadata, type ReelPlan, type SourceClip } from "./plan";
import {
  SOURCES_DIR,
  stageClips,
  stagedPath,
  UnreadableClipError,
  type LoadSource,
  type MediaOptions,
  type MediaSource,
  type Staged,
} from "./staging";
import { noProgress, noStageLog, timed, type StageLog } from "./timing";
import { openLocalVM } from "./vm/local";
import { hashOf, OVERLAY_FONT, type MediaMode, type MediaVM } from "./vm/media-vm";
import { openSandboxVM } from "./vm/sandbox";

type Mode = MediaMode;
type AnalysisPart = { startSec: number; durationSec: number; video: Buffer };
/** `onEncoded` receives how many seconds of the window being encoded are done. */
export type PreparedClip = ClipMetadata & { analysisParts: (onEncoded?: (seconds: number) => void) => AsyncIterable<AnalysisPart> };

/**
 * A licensed music track to lay under a render. `data` is the audio file
 * itself (MP3 or AAC/M4A, a few MB); it is written into the work directory,
 * so the VM needs no network access for it.
 */
export type Soundtrack = {
  data: Buffer;
  extension: "mp3" | "m4a" | "aac";
  /** Where in the track the reel starts, in seconds. */
  startSec?: number;
};

/**
 * A finished render. `cut` is the joined video before the soundtrack went on;
 * it is absent when there is no soundtrack, because `video` is then the cut.
 */
export type RenderedReel = { video: Buffer; cut?: Buffer };

// Bump when the same shots would produce different pictures (frame size,
// frame rate, padding, encoder settings), so stored cuts are not reused.
const CUT_VERSION = "v1";

/**
 * Identifies the pictures of a cut: the same shots of the same uploads in the
 * same order give the same key, whatever the title or music. Undefined if a
 * shot's clip is unknown.
 */
export function cutKey(segments: ReelPlan["segments"], clips: SourceClip[]): string | undefined {
  const pathnames = new Map(clips.map(clip => [clip.id, clip.pathname]));
  const shots = segments.map(({ clipId, startSec, endSec, overlay }) => [pathnames.get(clipId), startSec, endSec, overlay]);
  return shots.some(([pathname]) => pathname === undefined) ? undefined : hashOf(JSON.stringify([CUT_VERSION, shots]));
}

/** Fade-out at the end of the reel, so the music doesn't stop mid-note. */
const MUSIC_FADE_OUT_SEC = 1.2;

// Shots cut at once. Each cut is short, so per-process seek and startup time
// dominates; overlapping them keeps the 4 vCPUs busy.
const RENDER_CONCURRENCY = 4;

/**
 * Opens a media VM. With a `workspace` key (the project id), a sandbox is
 * reused across operations so the originals are copied in only once.
 */
async function openMediaVM(mode: Mode, workspace?: string): Promise<MediaVM> {
  return mode === "local" ? openLocalVM(workspace) : openSandboxVM(workspace);
}

function prepareAnalysis(
  vm: MediaVM,
  { metadata, paths }: Staged,
  workDir: string,
  progress = noProgress,
  log = noStageLog,
): PreparedClip[] {
  // Split long sources into equally sized continuous windows so no short tail
  // is lost. Produce proxies on demand to bound memory, not source duration.
  return metadata.map((clip, i) => ({
    ...clip,
    async *analysisParts(onEncoded?: (seconds: number) => void) {
      const windows = Math.ceil(clip.durationSec / 120);
      const out = `${workDir}/analysis-${i}.mp4`;
      for (let part = 0; part < windows; part++) {
        const startSec = clip.durationSec * (part / windows);
        const durationSec = clip.durationSec * ((part + 1) / windows) - startSec;
        progress(
          windows === 1
            ? `Making an analysis proxy for clip ${i + 1} of ${metadata.length}`
            : `Making an analysis proxy for clip ${i + 1} of ${metadata.length} (part ${part + 1} of ${windows})`,
        );
        try {
          const proxyStart = performance.now();
          await ffmpegTracked(
            vm,
            [
              ...ffFlags,
              "-ss",
              startSec.toFixed(6),
              "-threads",
              "0",
              ...inputFlags,
              "-i",
              stagedPath(paths, clip.id),
              "-t",
              durationSec.toFixed(6),
              "-map",
              "0:v:0",
              "-map",
              "0:a:0?",
              "-sn",
              "-dn",
              "-map_metadata",
              "-1",
              "-map_chapters",
              "-1",
              "-filter_threads",
              "1",
              "-vf",
              "tpad=stop=1:stop_mode=clone,fps=8:eof_action=pass,scale=360:480:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,setsar=1",
              "-c:v",
              "libx264",
              "-preset",
              "ultrafast",
              "-pix_fmt",
              "yuv420p",
              "-threads",
              "2",
              "-b:v",
              "200k",
              "-maxrate",
              "200k",
              "-bufsize",
              "200k",
              "-c:a",
              "aac",
              "-b:a",
              "32k",
              "-ac",
              "1",
              "-ar",
              "24000",
              "-movflags",
              "+faststart",
              out,
            ],
            durationSec,
            onEncoded && (fraction => onEncoded(fraction * durationSec)),
          );
          const video = await vm.read(out);
          await vm.run("rm", ["--", out]);
          log("proxy-encoded", performance.now() - proxyStart, { clip: i + 1, part: part + 1, parts: windows, bytes: video.length });
          yield { startSec, durationSec, video };
        } catch {
          throw new UnreadableClipError(clip.name);
        }
      }
    },
  }));
}

/** Runs `task` over `items` with at most `limit` in flight; rethrows the first failure. */
async function runLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  const pending = items.values();
  let failure: { cause: unknown } | undefined;
  const worker = async () => {
    while (!failure) {
      const next = pending.next();
      if (next.done) return;
      try {
        await task(next.value);
      } catch (cause) {
        failure ??= { cause };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.cause;
}

const CUT_FILE = "cut.mp4";

async function renderStage(
  vm: MediaVM,
  { metadata, paths }: Staged,
  workDir: string,
  plan: ReelPlan,
  progress = noProgress,
  log = noStageLog,
  soundtrack?: Soundtrack,
): Promise<RenderedReel> {
  const validated = validatePlan(plan, metadata);
  // Frame counts come from the running timeline position, so each shot ends on
  // the right frame of the whole reel. Compute them all before cutting in parallel.
  let timelineSec = 0;
  let timelineFrames = 0;
  const shots = validated.segments.map((segment, i) => {
    timelineSec += segment.endSec - segment.startSec;
    const nextFrame = Math.max(timelineFrames + 1, Math.round(timelineSec * 30));
    const frames = nextFrame - timelineFrames;
    timelineFrames = nextFrame;
    return { i, segment, frames, file: `part-${i}.mp4` };
  });
  const total = shots.length;
  let cut = 0;
  // Cutting spans 5–95% of a render, by frames encoded across the parallel
  // cuts; joining and saving take the rest.
  const totalFrames = timelineFrames;
  const framesDone = new Map<number, number>();
  let step = `Cutting ${total} shot${total === 1 ? "" : "s"}`;
  const cutPercent = () => 5 + (90 * [...framesDone.values()].reduce((a, b) => a + b, 0)) / totalFrames;
  progress(step, cutPercent());
  await runLimited(shots, RENDER_CONCURRENCY, async ({ i, segment, frames, file }) => {
    const filter = [
      "scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x181818",
      "setsar=1",
      "tpad=stop=1:stop_mode=clone",
      "fps=30:eof_action=pass",
      "tpad=stop_mode=clone:stop_duration=0.15",
    ];
    const text = segment.overlay.trim().replace(/[\r\n\t]/g, " ");
    if (text) {
      const overlayFile = `${workDir}/overlay-${i}.txt`;
      await vm.write(overlayFile, Buffer.from(text, "utf8"));
      // No model text is interpolated into a command or interpreted as drawtext directives.
      filter.push(
        `drawtext=fontfile=${OVERLAY_FONT}:textfile=${overlayFile}:expansion=none:fontsize=${Math.min(32, Math.floor(625 / Math.max(1, text.length * 0.95)))}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=18:x=(w-tw)/2:y=h*0.78`,
      );
    }
    const cutStart = performance.now();
    await ffmpegTracked(
      vm,
      [
        ...ffFlags,
        "-ss",
        segment.startSec.toFixed(3),
        "-threads",
        "0",
        ...inputFlags,
        "-i",
        stagedPath(paths, segment.clipId),
        "-frames:v",
        String(frames),
        "-map",
        "0:v:0",
        "-an",
        "-sn",
        "-dn",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-filter_threads",
        "1",
        "-vf",
        filter.join(","),
        "-c:v",
        "libx264",
        "-threads",
        "2",
        "-preset",
        "ultrafast",
        "-crf",
        "23",
        "-pix_fmt",
        "yuv420p",
        `${workDir}/${file}`,
      ],
      frames / 30,
      fraction => {
        framesDone.set(i, fraction * frames);
        progress(step, cutPercent());
      },
    );
    log("shot-cut", performance.now() - cutStart, { shot: i + 1, shots: total, frames });
    cut++;
    if (cut < total) {
      step = `Cut ${cut} of ${total} shots`;
      progress(step, cutPercent());
    }
  });
  progress("Joining shots into the final MP4", cutPercent());
  // Entries resolve relative to the list file, inside the work directory.
  await vm.write(`${workDir}/concat.txt`, Buffer.from(shots.map(({ file }) => `file '${file}'\n`).join("")));
  await timed(
    log,
    "join",
    () =>
      vm.run("ffmpeg", [
        ...ffFlags,
        "-f",
        "concat",
        "-safe",
        "1",
        "-i",
        `${workDir}/concat.txt`,
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        `${workDir}/${CUT_FILE}`,
      ]),
    () => ({ shots: total }),
  );
  if (!soundtrack) return { video: await vm.read(`${workDir}/${CUT_FILE}`) };
  progress("Adding the soundtrack", 96);
  await timed(log, "music", () => mixSoundtrack(vm, workDir, CUT_FILE, "reel.mp4", timelineFrames / 30, soundtrack));
  const [video, silent] = await Promise.all([vm.read(`${workDir}/reel.mp4`), vm.read(`${workDir}/${CUT_FILE}`)]);
  return { video, cut: silent };
}

/**
 * Lays `soundtrack` under the joined video, without re-encoding the video.
 * The track starts at its `startSec`, loops if it is shorter than the reel,
 * fades out over the last second or so, and is cut exactly at the reel's end.
 */
async function mixSoundtrack(vm: MediaVM, workDir: string, video: string, output: string, durationSec: number, soundtrack: Soundtrack) {
  const audio = `${workDir}/music.${soundtrack.extension}`;
  await vm.write(audio, soundtrack.data);
  const fade = Math.min(MUSIC_FADE_OUT_SEC, durationSec / 4);
  const startSec = Math.max(0, soundtrack.startSec ?? 0);
  await vm.run("ffmpeg", [
    ...ffFlags,
    "-i",
    `${workDir}/${video}`,
    "-stream_loop",
    "-1",
    ...(startSec > 0 ? ["-ss", startSec.toFixed(3)] : []),
    "-i",
    audio,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-c:v",
    "copy",
    "-af",
    `afade=t=in:st=0:d=0.05,afade=t=out:st=${(durationSec - fade).toFixed(3)}:d=${fade.toFixed(3)}`,
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-t",
    durationSec.toFixed(3),
    "-map_metadata",
    "-1",
    "-movflags",
    "+faststart",
    `${workDir}/${output}`,
  ]);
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
