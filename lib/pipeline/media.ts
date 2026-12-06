import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  /** Creates `file` atomically: it exists only once the whole source is written. */
  writeSource: (file: string, source: ClipStream) => Promise<void>;
  /** Ends this use of the VM: stops a one-shot VM, keeps a project's warm VM alive. */
  release: () => Promise<void>;
};
type ClipStream = AsyncIterable<Uint8Array>;
type LoadSource = (source: SourceClip) => Promise<ClipStream>;
/** A source to stage. A known size lets a warm VM verify its copy and make room for it. */
export type MediaSource = SourceClip & { size?: number };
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

// A project's warm sandbox stays alive this long after its last use, so the
// next analysis or render reuses the originals already staged in it.
const KEEP_WARM_MS = 10 * 60_000;
const KEEP_ALIVE_INTERVAL_MS = 60_000;
// Bump to stop reusing sandboxes created with an older layout or settings.
const WARM_LAYOUT_VERSION = "v1";
// Free disk to keep beyond an incoming original, for proxies and renders.
const DISK_HEADROOM_BYTES = 4 * 1024 ** 3;
// Shots cut at once. Each cut is short, so per-process seek and startup time
// dominates; overlapping them keeps the 4 vCPUs busy.
const RENDER_CONCURRENCY = 4;

const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");

function localVM(dir: string, keep: boolean): MediaVM {
  return {
    async run(program, args) {
      return (await exec(program, args, { cwd: dir, timeout: 900_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
    },
    read: (file) => readFile(join(dir, file)),
    write: (file, data) => writeFile(join(dir, file), data),
    async writeSource(file, source) {
      const temp = join(dir, `${file}.partial-${randomUUID()}`);
      try {
        await pipeline(Readable.from(validatedSource(source)), createWriteStream(temp, { flags: "wx" }));
        await rename(temp, join(dir, file));
      } finally { await rm(temp, { force: true }); }
    },
    release: keep ? async () => {} : () => rm(dir, { force: true, recursive: true }),
  };
}

type SandboxInstance = InstanceType<typeof import("@vercel/sandbox").Sandbox>;
type RunInSandbox = (program: string, args: string[], sudo?: boolean, timeoutMs?: number) => Promise<string>;

function sandboxRunner(sandbox: SandboxInstance): RunInSandbox {
  return async (program, args, sudo = false, timeoutMs) => {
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
}

const checkTools = (run: RunInSandbox) => Promise.all([
  run("ffmpeg", ["-version"], false, 5_000),
  run("ffprobe", ["-version"], false, 5_000),
  run("test", ["-r", OVERLAY_FONT], false, 5_000),
]);

function sandboxVM(sandbox: SandboxInstance, run: RunInSandbox, release: () => Promise<void>): MediaVM {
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
      const temp = `${file}.partial-${randomUUID()}`;
      const parts = await stageSourceParts(temp, source, (path, content) =>
        sandbox.writeFiles([{ path, content }], { signal: AbortSignal.timeout(45_000) }));
      // The names are fixed by LookLoop, not source filenames. Positional args
      // (no interpolation) keep assembly safe even if the name rules change.
      // The rename publishes the file only once it is complete.
      await run("sh", ["-ec", 'out="$1"; final="$2"; shift 2; cat -- "$@" > "$out"; rm -- "$@"; mv -f -- "$out" "$final"',
        "assemble", temp, file, ...parts], false, 300_000);
    },
    release,
  };
}

/** A fresh sandbox for a single operation, stopped when it ends. */
async function oneShotSandbox(snapshotId: string | undefined): Promise<MediaVM> {
  const { APIError, Sandbox } = await import("@vercel/sandbox");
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
  const run = sandboxRunner(sandbox);
  try {
    if (fromSnapshot) {
      // Fail closed rather than attempting package installation against private inputs.
      await checkTools(run);
    } else {
      try { await checkTools(run); }
      catch {
        // On the Vercel Ubuntu image, HTTPS reaches the official mirrors reliably;
        // HTTP was observed to hang. Leave other repositories and trust unchanged.
        await run("sed", ["-i", "-E", 's#http://((archive|security)\\.ubuntu\\.com/ubuntu/?)([[:space:]]|$)#https://\\1\\3#g',
          "/etc/apt/sources.list.d/ubuntu.sources"], true, 5_000);
        await run("apt-get", [...APT_LIMITS, "-o", "APT::Update::Error-Mode=any", "update", "-qq"], true, 55_000);
        await run("apt-get", [...APT_LIMITS, "install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"], true, 65_000);
        await checkTools(run);
      }
      await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
    }
  } catch (cause) {
    await sandbox.stop({ signal: AbortSignal.timeout(8_000) }).catch(() => undefined);
    throw new MediaSetupError(cause);
  }
  return sandboxVM(sandbox, run, async () => { await sandbox.stop(); });
}

/**
 * The project's named sandbox, booted from the FFmpeg snapshot with no
 * egress. It outlives each operation by KEEP_WARM_MS. A stopped one resumes
 * on its next command with a fresh disk, so callers re-check staged files.
 */
async function warmSandbox(workspace: string, snapshotId: string): Promise<MediaVM> {
  const { Sandbox } = await import("@vercel/sandbox");
  const name = `lookloop-${hashOf(`${WARM_LAYOUT_VERSION}\0${snapshotId}\0${workspace}`).slice(0, 32)}`;
  const signal = () => AbortSignal.timeout(25_000);
  let sandbox: SandboxInstance;
  try {
    sandbox = await Sandbox.getOrCreate({
      name, persistent: false, resources: { vcpus: 4 }, timeout: KEEP_WARM_MS,
      networkPolicy: "deny-all", source: { type: "snapshot", snapshotId }, signal: signal(),
    });
  } catch {
    // Another worker may have created it between our lookup and create.
    sandbox = await Sandbox.get({ name, signal: signal() });
  }
  // Inputs are private: never stage them in a sandbox that has egress.
  if (sandbox.networkPolicy !== "deny-all") {
    await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
  }
  const run = sandboxRunner(sandbox);
  // Also resumes a stopped sandbox. Fail closed if the snapshot lacks the tools.
  await checkTools(run);

  // Read the expiry fresh: a resumed session restarts its timeout.
  const keepAlive = async () => {
    const current = await Sandbox.get({ name, signal: AbortSignal.timeout(10_000) });
    const expiresAt = current.expiresAt?.getTime();
    if (current.status !== "running" || expiresAt === undefined) return;
    const remaining = expiresAt - Date.now();
    if (remaining < KEEP_WARM_MS - KEEP_ALIVE_INTERVAL_MS) {
      await current.extendTimeout(Math.ceil((KEEP_WARM_MS - remaining) / 1000) * 1000, { signal: AbortSignal.timeout(10_000) });
    }
  };
  try {
    await keepAlive();
  } catch (cause) {
    // Most likely the plan's maximum sandbox lifetime. Start a fresh session
    // (fresh disk, full timeout) rather than risk it ending mid-operation.
    console.warn("LookLoop could not extend the warm sandbox; restarting it.", cause instanceof Error ? cause.message.slice(0, 200) : "");
    await sandbox.stop({ signal: AbortSignal.timeout(15_000) });
    await checkTools(run);
  }
  const timer = setInterval(() => { keepAlive().catch(() => undefined); }, KEEP_ALIVE_INTERVAL_MS);
  timer.unref?.();
  return sandboxVM(sandbox, run, async () => {
    clearInterval(timer);
    // Restart the idle window from the end of this operation.
    await keepAlive().catch(() => undefined);
  });
}

/**
 * Opens a media VM. With a `workspace` key (the project id), a sandbox is
 * reused across operations so the originals are copied in only once.
 */
async function openMediaVM(mode: Mode, workspace?: string): Promise<MediaVM> {
  if (mode === "local") {
    if (process.env.VERCEL) throw new Error("Local media execution is disabled on Vercel.");
    if (workspace) {
      const dir = join(tmpdir(), "lookloop-media", hashOf(workspace).slice(0, 32));
      await mkdir(dir, { recursive: true });
      return localVM(dir, true);
    }
    return localVM(await mkdtemp(join(tmpdir(), "lookloop-")), false);
  }
  const snapshotId = process.env.LOOKLOOP_FFMPEG_SNAPSHOT?.trim();
  if (workspace && snapshotId) {
    try {
      return await warmSandbox(workspace, snapshotId);
    } catch (cause) {
      console.warn("LookLoop warm media sandbox is unavailable; using a one-shot sandbox.",
        cause instanceof Error ? cause.message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300) : "");
    }
  }
  return oneShotSandbox(snapshotId);
}

const inputFlags = ["-protocol_whitelist", "file,pipe", "-f", "mov"];
const ffFlags = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
const parseNumber = (n: unknown) => {
  const number = Number(n);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

// Keyed by storage path, which is unique per upload and never overwritten.
const SOURCES_DIR = "sources";
const sourcePath = (clip: SourceClip) => `${SOURCES_DIR}/${hashOf(clip.pathname).slice(0, 32)}.media`;

type Staged = { metadata: ClipMetadata[]; paths: Map<string, string> };

/** Sizes of files in the VM, -1 for missing. Marks found ones as recently used. */
async function stagedSizes(vm: MediaVM, paths: string[]): Promise<number[]> {
  const out = await vm.run("sh", ["-c",
    'for f in "$@"; do if [ -f "$f" ]; then wc -c < "$f" | tr -d " "; touch -c -- "$f"; else echo -1; fi; done',
    "sizes", ...paths]);
  const sizes = out.trim().split("\n").map(Number);
  if (sizes.length !== paths.length || sizes.some(n => !Number.isFinite(n))) throw new Error("Could not inspect staged sources.");
  return sizes;
}

/** Deletes least recently used staged sources not in `keep` until `bytes` fit. */
async function makeRoom(vm: MediaVM, bytes: number, keep: Set<string>) {
  const available = async () => Number((await vm.run("df", ["-Pk", SOURCES_DIR])).trim().split("\n").at(-1)?.split(/\s+/)[3]) * 1024;
  let free = await available();
  if (!Number.isFinite(free) || free >= bytes + DISK_HEADROOM_BYTES) return;
  const oldestFirst = (await vm.run("ls", ["-tr", SOURCES_DIR])).split("\n")
    .filter(name => name.endsWith(".media")).map(name => `${SOURCES_DIR}/${name}`).filter(path => !keep.has(path));
  for (const path of oldestFirst) {
    await vm.run("rm", ["-f", "--", path]);
    free = await available();
    if (free >= bytes + DISK_HEADROOM_BYTES) return;
  }
}

async function stageClips(vm: MediaVM, clips: MediaSource[], load: LoadSource, progress = noProgress): Promise<Staged> {
  const paths = new Map(clips.map(clip => [clip.id, sourcePath(clip)]));
  const wanted = clips.map(clip => paths.get(clip.id)!);
  const sizes = await stagedSizes(vm, wanted);
  const keep = new Set(wanted);
  const metadata: ClipMetadata[] = [];
  for (const [i, clip] of clips.entries()) {
    const path = wanted[i];
    const ready = sizes[i] > 0 && (clip.size === undefined || sizes[i] === clip.size);
    if (!ready) {
      progress(`Loading clip ${i + 1} of ${clips.length} into the editor`);
      if (clip.size !== undefined) await makeRoom(vm, clip.size, keep);
      // Transfer and decode errors are distinct in logs.
      await vm.writeSource(path, await load(clip));
    }
    try {
      const probe = JSON.parse(await vm.run("ffprobe", [
        "-v", "error", ...inputFlags, "-select_streams", "v:0",
        "-show_entries", "stream=width,height,duration:format=duration", "-of", "json", path,
      ])) as { streams?: Array<{width?: number; height?: number; duration?: string}>; format?: {duration?:string} };
      const video = probe.streams?.[0];
      const duration = parseNumber(video?.duration) ?? parseNumber(probe.format?.duration);
      if (!video?.width || !video?.height || !duration) throw new Error("Unsupported clip.");
      metadata.push({ id: clip.id, name: clip.name, pathname: clip.pathname, durationSec: duration, width: video.width, height: video.height });
    } catch {
      throw new UnreadableClipError(clip.name);
    }
  }
  checkClips(metadata);
  return { metadata, paths };
}

function prepareAnalysis(vm: MediaVM, { metadata, paths }: Staged, workDir: string, progress = noProgress): PreparedClip[] {
  // Split long sources into equally sized continuous windows so no short tail
  // is lost. Produce proxies on demand to bound memory, not source duration.
  return metadata.map((clip, i) => ({
    ...clip,
    async *analysisParts() {
      const windows = Math.ceil(clip.durationSec / 120);
      const out = `${workDir}/analysis-${i}.mp4`;
      for (let part = 0; part < windows; part++) {
        const startSec = clip.durationSec * (part / windows);
        const durationSec = clip.durationSec * ((part + 1) / windows) - startSec;
        progress(windows === 1
          ? `Making an analysis proxy for clip ${i + 1} of ${metadata.length}`
          : `Making an analysis proxy for clip ${i + 1} of ${metadata.length} (part ${part + 1} of ${windows})`);
        try {
          await vm.run("ffmpeg", [
            ...ffFlags, "-ss", startSec.toFixed(6), "-threads", "0", ...inputFlags, "-i", paths.get(clip.id)!,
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

/** Runs `task` over `items` with at most `limit` in flight; rethrows the first failure. */
async function runLimited<T>(items: T[], limit: number, task: (item: T) => Promise<void>) {
  let next = 0;
  let failure: { cause: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < items.length) {
      const item = items[next++];
      try { await task(item); }
      catch (cause) { failure ??= { cause }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.cause;
}

async function renderStage(vm: MediaVM, { metadata, paths }: Staged, workDir: string, plan: ReelPlan, progress = noProgress): Promise<Buffer> {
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
  progress(`Cutting ${total} shot${total === 1 ? "" : "s"}`);
  await runLimited(shots, RENDER_CONCURRENCY, async ({ i, segment, frames, file }) => {
    const filter = [
      "scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x181818", "setsar=1",
      "tpad=stop=1:stop_mode=clone", "fps=30:eof_action=pass",
      "tpad=stop_mode=clone:stop_duration=0.15",
    ];
    const text = segment.overlay.trim().replace(/[\r\n\t]/g, " ");
    if (text) {
      const overlayFile = `${workDir}/overlay-${i}.txt`;
      await vm.write(overlayFile, Buffer.from(text, "utf8"));
      // No model text is interpolated into a command or interpreted as drawtext directives.
      filter.push(`drawtext=fontfile=${OVERLAY_FONT}:textfile=${overlayFile}:expansion=none:fontsize=${Math.min(32, Math.floor(625 / Math.max(1, text.length * 0.95)))}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=18:x=(w-tw)/2:y=h*0.78`);
    }
    await vm.run("ffmpeg", [
      ...ffFlags, "-ss", segment.startSec.toFixed(3), "-threads", "0", ...inputFlags, "-i", paths.get(segment.clipId)!,
      "-frames:v", String(frames), "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
      "-filter_threads", "1", "-vf", filter.join(","), "-c:v", "libx264", "-threads", "2",
      "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p", `${workDir}/${file}`,
    ]);
    cut++;
    if (cut < total) progress(`Cut ${cut} of ${total} shots`);
  });
  progress("Joining shots into the final MP4");
  // Entries resolve relative to the list file, inside the work directory.
  await vm.write(`${workDir}/concat.txt`, Buffer.from(shots.map(({ file }) => `file '${file}'\n`).join("")));
  await vm.run("ffmpeg", [...ffFlags, "-f", "concat", "-safe", "1", "-i", `${workDir}/concat.txt`, "-c", "copy", "-movflags", "+faststart", `${workDir}/reel.mp4`]);
  return vm.read(`${workDir}/reel.mp4`);
}

/**
 * Runs one operation in its own work directory, so operations sharing a warm
 * VM never touch each other's files. Staged originals live outside it.
 */
async function withMedia<T>(mode: Mode, workspace: string | undefined, fn: (vm: MediaVM, workDir: string) => Promise<T>): Promise<T> {
  const vm = await openMediaVM(mode, workspace);
  const workDir = `work-${randomUUID()}`;
  try {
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
 * Pass the project id as `workspace` to reuse its warm VM and staged originals.
 */
export async function analyzeSources<T>(
  clips: MediaSource[], load: LoadSource, analyze: (prepared: PreparedClip[]) => Promise<T>,
  mode: Mode = "sandbox", progress = noProgress, workspace?: string,
): Promise<T> {
  progress("Starting the video processor");
  return withMedia(mode, workspace, async (vm, workDir) =>
    analyze(prepareAnalysis(vm, await stageClips(vm, clips, load, progress), workDir, progress)));
}

export async function renderReel(
  clips: MediaSource[], plan: ReelPlan, load: LoadSource,
  mode: Mode = "sandbox", progress = noProgress, workspace?: string,
): Promise<Buffer> {
  progress("Starting the video processor");
  return withMedia(mode, workspace, async (vm, workDir) =>
    renderStage(vm, await stageClips(vm, clips, load, progress), workDir, plan, progress));
}

// Keep media in a single short-lived sandbox instead of retransferring it between phases.
export async function produceReel(
  clips: SourceClip[],
  load: LoadSource,
  createPlan: (prepared: PreparedClip[]) => Promise<ReelPlan>,
  mode: Mode = "sandbox",
): Promise<{ plan: ReelPlan; video: Buffer }> {
  return withMedia(mode, undefined, async (vm, workDir) => {
    const staged = await stageClips(vm, clips, load);
    const plan = validatePlan(await createPlan(prepareAnalysis(vm, staged, workDir)), staged.metadata);
    return { plan, video: await renderStage(vm, staged, workDir, plan) };
  });
}
