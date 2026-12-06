// Makes the originals available in the media VM: reuses staged copies, makes
// room on disk, downloads or relays the rest, then probes every clip.
import { downloadDirect, fileSizes, type DirectItem, type DirectSource } from "./direct-download";
import { inputFlags, parseNumber } from "./ffmpeg";
import { checkClips, type ClipMetadata, type SourceClip } from "./plan";
import { mbPerSecond, noProgress, noStageLog, type MediaProgress, type StageLog } from "./timing";
import { CommandFailedError, hashOf, type ClipStream, type MediaVM } from "./vm/media-vm";

export type LoadSource = (source: SourceClip) => Promise<ClipStream>;
/** A source to stage. A known size lets a warm VM verify its copy and make room for it. */
export type MediaSource = SourceClip & { size?: number };
export type MediaOptions = {
  progress?: MediaProgress;
  /** The project id: reuses its warm VM and the originals already staged there. */
  workspace?: string;
  /** Lets a sandbox download originals itself; `load` remains the fallback. */
  direct?: DirectSource;
  /** Per-stage timing log. */
  log?: StageLog;
};

export class UnreadableClipError extends Error {
  constructor(name: string, options?: ErrorOptions) {
    super(`“${name.replace(/[“”]/g, '"')}” couldn’t be read. Try re-exporting it as an H.264 MP4.`, options);
    this.name = "UnreadableClipError";
  }
}

// Free disk to keep beyond an incoming original, for proxies and renders.
const DISK_HEADROOM_BYTES = 4 * 1024 ** 3;

// Keyed by storage path, which is unique per upload and never overwritten.
export const SOURCES_DIR = "sources";
const sourcePath = (clip: SourceClip) => `${SOURCES_DIR}/${hashOf(clip.pathname).slice(0, 32)}.media`;

export type Staged = { metadata: ClipMetadata[]; paths: Map<string, string> };

export function stagedPath(paths: Staged["paths"], clipId: string) {
  const path = paths.get(clipId);
  if (!path) throw new Error(`Clip ${clipId} was not staged.`);
  return path;
}

/**
 * Deletes least recently used staged sources not in `keep` until `bytes` plus
 * the headroom fit. A clip of unknown size gets the headroom only: there is
 * nothing to reserve for it (studio clips always carry their upload size), so
 * it is counted in the log instead. If `df` output can't be read, nothing
 * more is deleted and the log says so; the operation goes on, and a disk that
 * really is full fails the download or FFmpeg step with its own error.
 */
async function makeRoom(vm: MediaVM, bytes: number, unsized: number, keep: Set<string>, log: StageLog) {
  const start = performance.now();
  const needed = bytes + DISK_HEADROOM_BYTES;
  const available = async () => Number((await vm.run("df", ["-Pk", SOURCES_DIR])).trim().split("\n").at(-1)?.split(/\s+/)[3]) * 1024;
  let free = await available();
  let evicted = 0;
  if (Number.isFinite(free) && free < needed) {
    const oldestFirst = (await vm.run("ls", ["-tr", SOURCES_DIR]))
      .split("\n")
      .filter(name => name.endsWith(".media"))
      .map(name => `${SOURCES_DIR}/${name}`)
      .filter(path => !keep.has(path));
    for (const path of oldestFirst) {
      await vm.run("rm", ["-f", "--", path]);
      evicted++;
      free = await available();
      if (!Number.isFinite(free) || free >= needed) break;
    }
  }
  const took = performance.now() - start;
  if (Number.isFinite(free)) log("disk-room", took, { needed, free, evicted, unsized });
  else log("disk-check-unreadable", took, { needed, evicted, unsized });
}

// Partial downloads left by an interrupted operation; never mistaken for
// staged sources, but removed so they don't take up disk.
const STALE_PARTIAL_MINUTES = 60;

type StageOptions = Pick<MediaOptions, "progress" | "direct" | "log">;

async function probeClip(vm: MediaVM, clip: MediaSource, path: string): Promise<ClipMetadata> {
  let output: string;
  try {
    output = await vm.run("ffprobe", [
      "-v",
      "error",
      ...inputFlags,
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,duration:format=duration",
      "-of",
      "json",
      path,
    ]);
  } catch (cause) {
    // Only ffprobe rejecting the file says anything about the clip; a VM or
    // transport failure is passed on as it is.
    throw cause instanceof CommandFailedError ? new UnreadableClipError(clip.name, { cause }) : cause;
  }
  let probe: { streams?: Array<{ width?: number; height?: number; duration?: string }>; format?: { duration?: string } };
  try {
    probe = JSON.parse(output);
  } catch (cause) {
    throw new UnreadableClipError(clip.name, { cause });
  }
  const video = probe.streams?.[0];
  const duration = parseNumber(video?.duration) ?? parseNumber(probe.format?.duration);
  if (!video?.width || !video?.height || !duration) throw new UnreadableClipError(clip.name);
  return { id: clip.id, name: clip.name, pathname: clip.pathname, durationSec: duration, width: video.width, height: video.height };
}

/**
 * Makes each original available in the VM at a path keyed by its storage
 * path. Reuses copies whose size matches the upload. Missing clips are
 * downloaded by the VM in parallel when `direct` is given; the rest, or any
 * that fail, are relayed through this process one at a time.
 */
export async function stageClips(
  vm: MediaVM,
  clips: MediaSource[],
  load: LoadSource,
  { progress = noProgress, direct, log = noStageLog }: StageOptions = {},
): Promise<Staged> {
  const start = performance.now();
  const paths = new Map(clips.map(clip => [clip.id, sourcePath(clip)]));
  const sources = clips.map((clip, index) => ({ clip, index, path: stagedPath(paths, clip.id) }));
  const wanted = sources.map(({ path }) => path);
  // One size per path, in order (-1 when missing); `fileSizes` checks the count.
  const sizes = await fileSizes(vm, wanted, true);
  const keep = new Set(wanted);
  const missing: DirectItem[] = [];
  const unsized: { clip: MediaSource; index: number; path: string }[] = [];
  for (const { clip, index, path } of sources) {
    const size = sizes[index] ?? -1;
    const ready = size > 0 && (clip.size === undefined || size === clip.size);
    if (ready) log("clip-staged", 0, { clip: index + 1, bytes: size, via: "reused" });
    else if (clip.size !== undefined) missing.push({ clip: { ...clip, size: clip.size }, index, path });
    else unsized.push({ clip, index, path });
  }

  if (missing.length || unsized.length) {
    await vm
      .run("find", [SOURCES_DIR, "-maxdepth", "1", "-name", "*.partial-*", "-mmin", `+${STALE_PARTIAL_MINUTES}`, "-delete"])
      .catch(() => undefined);
    // Evict before any download, for everything this operation will add.
    await makeRoom(
      vm,
      missing.reduce((sum, { clip }) => sum + clip.size, 0),
      unsized.length,
      keep,
      log,
    );
  }
  const relay = direct && vm.allowEgress ? await downloadDirect(vm, missing, direct, { progress, log }) : missing;
  for (const { clip, index, path } of [...relay, ...unsized].sort((a, b) => a.index - b.index)) {
    progress(`Loading clip ${index + 1} of ${clips.length} into the editor`);
    const relayStart = performance.now();
    // Transfer and decode errors are distinct in logs.
    await vm.writeSource(path, await load(clip));
    const took = performance.now() - relayStart;
    log("clip-staged", took, {
      clip: index + 1,
      bytes: clip.size ?? -1,
      via: "relay",
      ...(clip.size && { mbps: mbPerSecond(clip.size, took) }),
    });
  }

  const metadata = await Promise.all(sources.map(({ clip, path }) => probeClip(vm, clip, path)));
  checkClips(metadata);
  log("sources-ready", performance.now() - start, {
    clips: clips.length,
    downloaded: missing.length - relay.length,
    relayed: relay.length + unsized.length,
  });
  return { metadata, paths };
}
