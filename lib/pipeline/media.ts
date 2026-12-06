import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  checkClips, validatePlan,
  type ClipMetadata, type ReelPlan, type SourceClip,
} from "./plan";

const exec = promisify(execFile);
const OVERLAY_FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

// Only needed for local experimentation or deployments without a prepared image.
// Limit individual HTTP requests as well as the full apt command.
const APT_LIMITS = [
  "-o", "Acquire::Retries=0",
  "-o", "Acquire::http::Timeout=8",
  "-o", "Acquire::https::Timeout=8",
  "-o", "Acquire::ForceIPv4=true",
];


type MediaVM = {
  run: (program: string, args: string[]) => Promise<string>;
  read: (file: string) => Promise<Buffer>;
  write: (file: string, data: Buffer) => Promise<void>;
  writeSource: (file: string, source: ClipStream) => Promise<void>;
  stop: () => Promise<void>;
};
type ClipStream = AsyncIterable<Uint8Array>;
type LoadSource = (source: SourceClip) => Promise<ClipStream>;
export type MediaMode = "sandbox" | "local";
type Mode = MediaMode;
/** Optional human-readable progress for long media steps. Never receives media or paths. */
export type MediaProgress = (step: string) => void;
const noProgress: MediaProgress = () => {};
export type AnalysisPart = { startSec: number; durationSec: number; video: Buffer };
export type PreparedClip = ClipMetadata & { analysisParts: () => AsyncIterable<AnalysisPart> };

export class UnreadableClipError extends Error {
  constructor(name: string) {
    super(`“${name.replace(/[“”]/g, '"')}” couldn’t be read. Try re-exporting it as an H.264 MP4.`);
    this.name = "UnreadableClipError";
  }
}

export class MediaSetupError extends Error {
  constructor(cause: unknown) {
    super("The video processor could not initialize.", { cause });
    this.name = "MediaSetupError";
  }
}

// Sandbox file uploads accept byte arrays only. Use fixed chunks, not a full source
// in memory, and let the control plane carry bytes without giving the VM Blob access.
const PART_BYTES = 16 * 1024 * 1024;
const UPLOAD_CONCURRENCY = 4;

async function* validatedSource(source: ClipStream) {
  let hasContent = false;
  for await (const chunk of source) {
    if (chunk.byteLength) {
      hasContent = true;
      yield chunk;
    }
  }
  if (!hasContent) throw new Error("The source clip is empty.");
}

async function* splitSource(source: ClipStream) {
  let part = Buffer.allocUnsafe(PART_BYTES);
  let used = 0;
  for await (const chunk of validatedSource(source)) {
    for (let offset = 0; offset < chunk.length;) {
      const count = Math.min(PART_BYTES - used, chunk.length - offset);
      part.set(chunk.subarray(offset, offset + count), used);
      offset += count;
      used += count;
      if (used === PART_BYTES) {
        yield part;
        part = Buffer.allocUnsafe(PART_BYTES);
        used = 0;
      }
    }
  }
  if (used) yield part.subarray(0, used);
}

export async function stageSourceParts(file: string, source: ClipStream, writePart: (path: string, content: Buffer) => Promise<void>) {
  const parts: string[] = [];
  const batch: Promise<void>[] = [];
  // Each promise is handled immediately even if input reading fails before
  // its batch is awaited. Never stop the VM while writes are in flight.
  let failed = false;
  let cause: unknown;
  try {
    for await (const content of splitSource(source)) {
      const path = `${file}.part-${parts.length}`;
      parts.push(path);
      batch.push(writePart(path, content).catch(error => { failed = true; cause = error; }));
      if (batch.length === UPLOAD_CONCURRENCY) {
        await Promise.all(batch.splice(0));
        if (failed) throw cause;
      }
    }
  } finally {
    await Promise.all(batch);
  }
  if (failed) throw cause;
  return parts;
}

async function createMediaVM(mode: Mode): Promise<MediaVM> {
  if (mode === "local") {
    if (process.env.VERCEL) throw new Error("Local media execution is disabled on Vercel.");
    const dir = await mkdtemp(join(tmpdir(), "lookloop-"));
    return {
      async run(program, args) {
        return (await exec(program, args, { cwd: dir, timeout: 900_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      },
      read: (file) => readFile(join(dir, file)),
      write: (file, data) => writeFile(join(dir, file), data),
      async writeSource(file, source) {
        await pipeline(Readable.from(validatedSource(source)), createWriteStream(join(dir, file), { flags: "wx" }));
      },
      stop: () => rm(dir, { force: true, recursive: true }),
    };
  }

  const { APIError, Sandbox } = await import("@vercel/sandbox");
  const snapshotId = process.env.LOOKLOOP_FFMPEG_SNAPSHOT?.trim();
  const vmOptions = {
    persistent: false,
    // 4K sources are decode-bound. The Sandbox API currently rejects more than
    // 4 vCPUs for this team (400 `resources.vcpus` should be <= 4).
    resources: { vcpus: 4 },
    // Outlive the reel route's 1800s maxDuration; stop() still ends it early.
    timeout: 1_810_000,
  } as const;
  // A prepared snapshot boots with no egress, even during verification.
  let fromSnapshot = false;
  const sandbox = await (async () => {
    if (snapshotId) {
      try {
        const vm = await Sandbox.create({ ...vmOptions, signal: AbortSignal.timeout(25_000),
          networkPolicy: "deny-all", source: { type: "snapshot", snapshotId } });
        fromSnapshot = true;
        return vm;
      } catch (cause) {
        if (!(cause instanceof APIError) || ![404, 410].includes(cause.response.status)) throw cause;
        console.warn("LookLoop media snapshot is unavailable; falling back to bounded HTTPS setup.");
      }
    }
    return Sandbox.create({ ...vmOptions, signal: AbortSignal.timeout(25_000), networkPolicy: "allow-all" });
  })().catch((cause: unknown) => { throw new MediaSetupError(cause); });
  const run = async (program: string, args: string[], sudo = false, timeoutMs?: number) => {
    const command = await sandbox.runCommand({
      cmd: program,
      args,
      sudo,
      ...(timeoutMs && { timeoutMs }),
      ...(sudo && { env: { DEBIAN_FRONTEND: "noninteractive" } }),
    });
    if (command.exitCode !== 0) {
      if (program === "apt-get") console.error("LookLoop FFmpeg installation:", (await command.stderr()).replace(/https?:\/\/\S+/gi, "[url]").slice(-700));
      throw new Error(`Sandbox ${program} exited with code ${command.exitCode}.`);
    }
    return command.stdout();
  };
  const checkTools = async () => {
    await Promise.all([
      run("ffmpeg", ["-version"], false, 5_000),
      run("ffprobe", ["-version"], false, 5_000),
      run("test", ["-r", OVERLAY_FONT], false, 5_000),
    ]);
  };
  try {
    if (fromSnapshot) {
      // Fail closed rather than attempting package installation against private inputs.
      await checkTools();
    } else {
      try { await checkTools(); }
      catch {
        // On the Vercel Ubuntu image, HTTPS reaches the official mirrors reliably;
        // HTTP was observed to hang. Leave other repositories and trust unchanged.
        await run("sed", ["-i", "-E", 's#http://((archive|security)\\.ubuntu\\.com/ubuntu/?)([[:space:]]|$)#https://\\1\\3#g',
          "/etc/apt/sources.list.d/ubuntu.sources"], true, 5_000);
        await run("apt-get", [...APT_LIMITS, "-o", "APT::Update::Error-Mode=any", "update", "-qq"], true, 55_000);
        await run("apt-get", [...APT_LIMITS, "install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"], true, 65_000);
        await checkTools();
      }
      await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
    }
  } catch (cause) {
    await sandbox.stop({ signal: AbortSignal.timeout(8_000) }).catch(() => undefined);
    throw new MediaSetupError(cause);
  }
  return {
    run,
    async read(file) {
      const data = await sandbox.readFileToBuffer({ path: file });
      if (!data) throw new Error(`Sandbox did not generate ${file}.`);
      return data;
    },
    async write(file, data) {
      await sandbox.writeFiles([{ path: file, content: data }]);
    },
    async writeSource(file, source) {
      const parts = await stageSourceParts(file, source, (path, content) =>
        sandbox.writeFiles([{ path, content }], { signal: AbortSignal.timeout(45_000) }));
      // The names are fixed by LookLoop, not source filenames. Positional args
      // (no interpolation) keep assembly safe even if the name rules change.
      await run("sh", ["-ec", 'out="$1"; shift; cat -- "$@" > "$out"; rm -- "$@"', "assemble", file, ...parts], false, 300_000);
    },
    async stop() { await sandbox.stop(); },
  };
}

const inputFlags = ["-protocol_whitelist", "file,pipe", "-f", "mov"];
const inputName = (i: number) => `source-${i}.mp4`;
const ffFlags = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
const parseNumber = (n: unknown) => {
  const number = Number(n);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

async function stageClips(vm: MediaVM, clips: SourceClip[], load: LoadSource, progress = noProgress): Promise<ClipMetadata[]> {
  const output: ClipMetadata[] = [];
  for (const [i, clip] of clips.entries()) {
    const path = inputName(i);
    progress(`Loading clip ${i + 1} of ${clips.length} into the editor`);
    // Transfer and decode errors are distinct in logs.
    await vm.writeSource(path, await load(clip));
    try {
      const probe = JSON.parse(await vm.run("ffprobe", [
        "-v", "error", ...inputFlags, "-select_streams", "v:0",
        "-show_entries", "stream=width,height,duration:format=duration", "-of", "json", path,
      ])) as { streams?: Array<{width?: number; height?: number; duration?: string}>; format?: {duration?:string} };
      const video = probe.streams?.[0];
      const duration = parseNumber(video?.duration) ?? parseNumber(probe.format?.duration);
      if (!video?.width || !video?.height || !duration) throw new Error("Unsupported clip.");
      output.push({ ...clip, durationSec: duration, width: video.width, height: video.height });
    } catch {
      throw new UnreadableClipError(clip.name);
    }
  }
  checkClips(output);
  return output;
}

function prepareAnalysis(vm: MediaVM, metadata: ClipMetadata[], progress = noProgress): PreparedClip[] {
  // Split long sources into equally sized continuous windows so no short tail
  // is lost. Produce proxies on demand to bound memory, not source duration.
  return metadata.map((clip, i) => ({
    ...clip,
    async *analysisParts() {
      const windows = Math.ceil(clip.durationSec / 120);
      const out = `analysis-${i}.mp4`;
      for (let part = 0; part < windows; part++) {
        const startSec = clip.durationSec * (part / windows);
        const durationSec = clip.durationSec * ((part + 1) / windows) - startSec;
        progress(windows === 1
          ? `Making an analysis proxy for clip ${i + 1} of ${metadata.length}`
          : `Making an analysis proxy for clip ${i + 1} of ${metadata.length} (part ${part + 1} of ${windows})`);
        try {
          await vm.run("ffmpeg", [
            ...ffFlags, "-ss", startSec.toFixed(6), "-threads", "0", ...inputFlags, "-i", inputName(i),
            "-t", durationSec.toFixed(6), "-map", "0:v:0", "-map", "0:a:0?",
            "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1", "-filter_threads", "1",
            "-vf", "tpad=stop=1:stop_mode=clone,fps=8:eof_action=pass,scale=360:480:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=fast_bilinear,setsar=1",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-threads", "2",
            "-b:v", "200k", "-maxrate", "200k", "-bufsize", "200k", "-c:a", "aac", "-b:a", "32k",
            "-ac", "1", "-ar", "24000", "-movflags", "+faststart", out,
          ]);
          const video = await vm.read(out);
          await vm.run("rm", ["--", out]);
          yield { startSec, durationSec, video };
        } catch {
          throw new UnreadableClipError(clip.name);
        }
      }
    },
  }));
}

async function renderStage(vm: MediaVM, metadata: ClipMetadata[], plan: ReelPlan, progress = noProgress): Promise<Buffer> {
  const validated = validatePlan(plan, metadata);
  const parts: string[] = [];
  let timelineSec = 0;
  let timelineFrames = 0;
  for (const [i, segment] of validated.segments.entries()) {
    const sourceIndex = metadata.findIndex(c => c.id === segment.clipId);
    progress(`Cutting shot ${i + 1} of ${validated.segments.length}`);
    timelineSec += segment.endSec - segment.startSec;
    const nextFrame = Math.max(timelineFrames + 1, Math.round(timelineSec * 30));
    const frames = nextFrame - timelineFrames;
    timelineFrames = nextFrame;
    const filter = [
      "scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x181818", "setsar=1",
      "tpad=stop=1:stop_mode=clone", "fps=30:eof_action=pass",
      "tpad=stop_mode=clone:stop_duration=0.15",
    ];
    const text = segment.overlay.trim().replace(/[\r\n\t]/g, " ");
    if (text) {
      const overlayFile = `overlay-${i}.txt`;
      await vm.write(overlayFile, Buffer.from(text, "utf8"));
      // No model text is interpolated into a command or interpreted as drawtext directives.
      filter.push(`drawtext=fontfile=${OVERLAY_FONT}:textfile=${overlayFile}:expansion=none:fontsize=${Math.min(32, Math.floor(625 / Math.max(1, text.length * 0.95)))}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=18:x=(w-tw)/2:y=h*0.78`);
    }
    const out = `part-${i}.mp4`;
    await vm.run("ffmpeg", [
      ...ffFlags, "-ss", segment.startSec.toFixed(3), "-threads", "0", ...inputFlags, "-i", inputName(sourceIndex),
      "-frames:v", String(frames), "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
      "-filter_threads", "1", "-vf", filter.join(","), "-c:v", "libx264", "-threads", "2",
      "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p", out,
    ]);
    parts.push(out);
  }
  progress("Joining shots into the final MP4");
  await vm.write("concat.txt", Buffer.from(parts.map(name => `file '${name}'\n`).join("")));
  await vm.run("ffmpeg", [...ffFlags, "-f", "concat", "-safe", "1", "-i", "concat.txt", "-c", "copy", "-movflags", "+faststart", "reel.mp4"]);
  return vm.read("reel.mp4");
}

async function withMediaVM<T>(mode: Mode, fn: (vm: MediaVM) => Promise<T>): Promise<T> {
  const vm = await createMediaVM(mode);
  try {
    return await fn(vm);
  } finally {
    await vm.stop().catch(() => undefined);
  }
}

/**
 * Stages the sources once and keeps the media VM alive while `analyze` pulls
 * analysis proxies on demand (long clips are split into windows lazily).
 */
export async function analyzeSources<T>(
  clips: SourceClip[], load: LoadSource, analyze: (prepared: PreparedClip[]) => Promise<T>,
  mode: Mode = "sandbox", progress = noProgress,
): Promise<T> {
  progress("Starting the video processor");
  return withMediaVM(mode, async vm => analyze(prepareAnalysis(vm, await stageClips(vm, clips, load, progress), progress)));
}

export async function renderReel(clips: SourceClip[], plan: ReelPlan, load: LoadSource, mode: Mode = "sandbox", progress = noProgress): Promise<Buffer> {
  progress("Starting the video processor");
  return withMediaVM(mode, async vm => renderStage(vm, await stageClips(vm, clips, load, progress), plan, progress));
}

// Keep media in a single short-lived sandbox instead of retransferring it between phases.
export async function produceReel(
  clips: SourceClip[],
  load: LoadSource,
  createPlan: (prepared: PreparedClip[]) => Promise<ReelPlan>,
  mode: Mode = "sandbox",
): Promise<{ plan: ReelPlan; video: Buffer }> {
  return withMediaVM(mode, async vm => {
    const metadata = await stageClips(vm, clips, load);
    const plan = validatePlan(await createPlan(prepareAnalysis(vm, metadata)), metadata);
    return { plan, video: await renderStage(vm, metadata, plan) };
  });
}
