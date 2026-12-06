// Renders a reel from staged originals: cuts the shots in parallel, joins
// them, and lays a soundtrack under the cut.
import { ffFlags, ffmpegTracked, inputFlags } from "./ffmpeg";
import { validatePlan, type ReelPlan, type SourceClip } from "./plan";
import { stagedPath, type Staged } from "./staging";
import { noProgress, noStageLog, timed } from "./timing";
import { hashOf, OVERLAY_FONT, type MediaVM } from "./vm/media-vm";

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

export const CUT_FILE = "cut.mp4";

export async function renderStage(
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
export async function mixSoundtrack(
  vm: MediaVM,
  workDir: string,
  video: string,
  output: string,
  durationSec: number,
  soundtrack: Soundtrack,
) {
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
