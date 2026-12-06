// Small analysis proxies of the staged originals, encoded on demand in
// windows of up to 120 s for the vision model.
import { ffFlags, ffmpegTracked, inputFlags } from "./ffmpeg";
import type { ClipMetadata } from "./plan";
import { stagedPath, UnreadableClipError, type Staged } from "./staging";
import { noProgress, noStageLog } from "./timing";
import { CommandFailedError, type MediaVM } from "./vm/media-vm";

type AnalysisPart = { startSec: number; durationSec: number; video: Buffer };
/** `onEncoded` receives how many seconds of the window being encoded are done. */
export type PreparedClip = ClipMetadata & { analysisParts: (onEncoded?: (seconds: number) => void) => AsyncIterable<AnalysisPart> };

export function prepareAnalysis(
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
        const proxyStart = performance.now();
        try {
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
        } catch (cause) {
          // Only ffmpeg rejecting the file says anything about the clip.
          throw cause instanceof CommandFailedError ? new UnreadableClipError(clip.name, { cause }) : cause;
        }
        const video = await vm.read(out);
        // The proxy is already in memory. If it can't be deleted, the next window
        // overwrites it and the work directory is removed when the operation ends.
        await vm.run("rm", ["--", out]).catch(() => undefined);
        log("proxy-encoded", performance.now() - proxyStart, { clip: i + 1, part: part + 1, parts: windows, bytes: video.length });
        yield { startSec, durationSec, video };
      }
    },
  }));
}
