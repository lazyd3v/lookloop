import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { downloadDirect, fileSizes, type DirectItem, type DirectSource } from "./direct-download";
import { checkClips, validatePlan, type ClipMetadata, type ReelPlan, type SourceClip } from "./plan";
import { mbPerSecond, noStageLog, timed, type StageLog } from "./timing";

const exec = promisify(execFile);
const OVERLAY_FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

// Only needed for local experimentation or deployments without a prepared image.
// Limit individual HTTP requests as well as the full apt command.
const APT_LIMITS = [
  "-o",
  "Acquire::Retries=0",
  "-o",
  "Acquire::http::Timeout=8",
  "-o",
  "Acquire::https::Timeout=8",
  "-o",
  "Acquire::ForceIPv4=true",
];

export type MediaVM = {
  /** For timing logs: a project's reused sandbox, a single-use sandbox, or a local directory. */
  kind: "warm" | "one-shot" | "local";
  /** Returns stdout; `onStdout` also receives it as it arrives. */
  run: (program: string, args: string[], onStdout?: (text: string) => void) => Promise<string>;
  read: (file: string) => Promise<Buffer>;
  write: (file: string, data: Buffer) => Promise<void>;
  /** Creates `file` atomically: it exists only once the whole source is written. */
  writeSource: (file: string, source: ClipStream) => Promise<void>;
  /** Ends this use of the VM: stops a one-shot VM, keeps a project's warm VM alive. */
  release: () => Promise<void>;
  /**
   * Restricts egress to exactly these hosts so the VM can download originals
   * itself. Absent where direct downloads are unsupported (local mode).
   */
  allowEgress?: (hosts: string[]) => Promise<void>;
};
type ClipStream = AsyncIterable<Uint8Array>;
type LoadSource = (source: SourceClip) => Promise<ClipStream>;
/** A source to stage. A known size lets a warm VM verify its copy and make room for it. */
export type MediaSource = SourceClip & { size?: number };
export type MediaMode = "sandbox" | "local";
type Mode = MediaMode;
/**
 * Optional human-readable progress for long media steps, with the operation's
 * overall percent done where this module knows it. Never receives media or paths.
 */
export type MediaProgress = (step: string, percent?: number) => void;
const noProgress: MediaProgress = () => {};
export type AnalysisPart = { startSec: number; durationSec: number; video: Buffer };
/** `onEncoded` receives how many seconds of the window being encoded are done. */
export type PreparedClip = ClipMetadata & { analysisParts: (onEncoded?: (seconds: number) => void) => AsyncIterable<AnalysisPart> };
export type { DirectSource } from "./direct-download";
export type MediaOptions = {
  progress?: MediaProgress;
  /** The project id: reuses its warm VM and the originals already staged there. */
  workspace?: string;
  /** Lets a sandbox download originals itself; `load` remains the fallback. */
  direct?: DirectSource;
  /** Per-stage timing log. */
  log?: StageLog;
};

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

// The relay path (fallback and local mode). Sandbox file uploads accept byte arrays
// only: use fixed chunks, not a full source in memory. The control plane carries the
// bytes, so this path needs no egress at all.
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
    for (let offset = 0; offset < chunk.length; ) {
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
      batch.push(
        writePart(path, content).catch(error => {
          failed = true;
          cause = error;
        }),
      );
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

// A project's sandbox keeps running this long after its last use, so the next
// analysis or render starts at once.
const KEEP_WARM_MS = 10 * 60_000;
// When it stops, its disk (the staged originals) is saved, and kept this long
// after its last use. Storing it costs less than downloading the originals
// from Blob again, as long as the creator comes back within a few weeks.
const KEEP_DISK_MS = 7 * 24 * 60 * 60_000;
const KEEP_ALIVE_INTERVAL_MS = 60_000;
// Bump to stop reusing sandboxes created with an older layout or settings.
const WARM_LAYOUT_VERSION = "v2";
// Free disk to keep beyond an incoming original, for proxies and renders.
const DISK_HEADROOM_BYTES = 4 * 1024 ** 3;
// Shots cut at once. Each cut is short, so per-process seek and startup time
// dominates; overlapping them keeps the 4 vCPUs busy.
const RENDER_CONCURRENCY = 4;

const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");

/** A local directory as the media VM. `allowEgress` exists only when given (tests). */
export function localVM(dir: string, keep: boolean, allowEgress?: (hosts: string[]) => Promise<void>): MediaVM {
  return {
    kind: "local",
    ...(allowEgress && { allowEgress }),
    async run(program, args, onStdout) {
      if (!onStdout) return (await exec(program, args, { cwd: dir, timeout: 900_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      return streamLocal(program, args, dir, onStdout);
    },
    read: file => readFile(join(dir, file)),
    write: (file, data) => writeFile(join(dir, file), data),
    async writeSource(file, source) {
      const temp = join(dir, `${file}.partial-${randomUUID()}`);
      try {
        await pipeline(Readable.from(validatedSource(source)), createWriteStream(temp, { flags: "wx" }));
        await rename(temp, join(dir, file));
      } finally {
        await rm(temp, { force: true });
      }
    },
    release: keep ? async () => {} : () => rm(dir, { force: true, recursive: true }),
  };
}

/** Runs a local program and passes its stdout on as it arrives. */
function streamLocal(program: string, args: string[], cwd: string, onStdout: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, timeout: 900_000, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      onStdout(text);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", code =>
      code === 0 ? resolve(stdout) : reject(new Error(`${program} exited with code ${code}.${stderr && ` ${stderr.trim()}`}`)),
    );
  });
}

type SandboxInstance = InstanceType<typeof import("@vercel/sandbox").Sandbox>;
type RunInSandbox = (
  program: string,
  args: string[],
  sudo?: boolean,
  timeoutMs?: number,
  onStdout?: (text: string) => void,
) => Promise<string>;

function sandboxRunner(sandbox: SandboxInstance): RunInSandbox {
  return async (program, args, sudo = false, timeoutMs, onStdout) => {
    const params = {
      cmd: program,
      args,
      sudo,
      ...(timeoutMs && { timeoutMs }),
      ...(sudo && { env: { DEBIAN_FRONTEND: "noninteractive" } }),
    };
    if (onStdout) {
      // Detached, so output can be read while the command runs.
      const running = await sandbox.runCommand({ ...params, detached: true });
      let stdout = "";
      for await (const line of running.logs()) {
        if (line.stream === "stdout") {
          stdout += line.data;
          onStdout(line.data);
        }
      }
      const finished = await running.wait();
      if (finished.exitCode !== 0) throw new Error(`Sandbox ${program} exited with code ${finished.exitCode}.`);
      return stdout;
    }
    const command = await sandbox.runCommand(params);
    if (command.exitCode !== 0) {
      if (program === "apt-get")
        console.error("LookLoop FFmpeg installation:", (await command.stderr()).replace(/https?:\/\/\S+/gi, "[url]").slice(-700));
      throw new Error(`Sandbox ${program} exited with code ${command.exitCode}.`);
    }
    return command.stdout();
  };
}

const checkTools = (run: RunInSandbox) =>
  Promise.all([
    run("ffmpeg", ["-version"], false, 5_000),
    run("ffprobe", ["-version"], false, 5_000),
    run("test", ["-r", OVERLAY_FONT], false, 5_000),
  ]);

type SandboxPolicy = SandboxInstance["networkPolicy"];
/**
 * The only policies LookLoop leaves on a media sandbox: no egress, or a plain
 * list of exact hosts (the Blob store, set for direct downloads). No wildcards,
 * subnets or per-host rules.
 */
export function isRestrictedPolicy(policy: SandboxPolicy | unknown): boolean {
  if (policy === "deny-all") return true;
  if (!policy || typeof policy !== "object") return false;
  const entries = Object.entries(policy).filter(([, value]) => value !== undefined);
  const allow = (policy as { allow?: unknown }).allow;
  return (
    entries.length === 1 &&
    entries[0]?.[0] === "allow" &&
    Array.isArray(allow) &&
    allow.every(host => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))
  );
}

function sandboxVM(sandbox: SandboxInstance, run: RunInSandbox, release: () => Promise<void>, kind: "warm" | "one-shot"): MediaVM {
  return {
    kind,
    run: (program, args, onStdout) => run(program, args, false, undefined, onStdout),
    async allowEgress(hosts) {
      const allow = [...new Set(hosts)].sort();
      if (!allow.length || !allow.every(host => /^[a-z0-9.-]+$/i.test(host))) throw new Error("Invalid egress host.");
      const current = sandbox.networkPolicy as { allow?: unknown } | string | undefined;
      const currentAllow = typeof current === "object" && Array.isArray(current.allow) ? [...current.allow].sort() : undefined;
      if (isRestrictedPolicy(current) && JSON.stringify(currentAllow) === JSON.stringify(allow)) return;
      await sandbox.update({ networkPolicy: { allow } }, { signal: AbortSignal.timeout(10_000) });
    },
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
        sandbox.writeFiles([{ path, content }], { signal: AbortSignal.timeout(45_000) }),
      );
      // The names are fixed by LookLoop, not source filenames. Positional args
      // (no interpolation) keep assembly safe even if the name rules change.
      // The rename publishes the file only once it is complete.
      await run(
        "sh",
        [
          "-ec",
          'out="$1"; final="$2"; shift 2; cat -- "$@" > "$out"; rm -- "$@"; mv -f -- "$out" "$final"',
          "assemble",
          temp,
          file,
          ...parts,
        ],
        false,
        300_000,
      );
    },
    release,
  };
}

/**
 * A fresh sandbox for a single operation, stopped when it ends. It starts
 * with no egress; direct downloads later allow only the Blob store's host.
 */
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
        const vm = await Sandbox.create({
          ...vmOptions,
          signal: AbortSignal.timeout(25_000),
          networkPolicy: "deny-all",
          source: { type: "snapshot", snapshotId },
        });
        fromSnapshot = true;
        return vm;
      } catch (cause) {
        if (!(cause instanceof APIError) || ![404, 410].includes(cause.response.status)) throw cause;
        console.warn("LookLoop media snapshot is unavailable; falling back to bounded HTTPS setup.");
      }
    }
    return Sandbox.create({ ...vmOptions, signal: AbortSignal.timeout(25_000), networkPolicy: "allow-all" });
  })().catch((cause: unknown) => {
    throw new MediaSetupError(cause);
  });
  const run = sandboxRunner(sandbox);
  try {
    if (fromSnapshot) {
      // Fail closed rather than attempting package installation against private inputs.
      await checkTools(run);
    } else {
      try {
        await checkTools(run);
      } catch {
        // On the Vercel Ubuntu image, HTTPS reaches the official mirrors reliably;
        // HTTP was observed to hang. Leave other repositories and trust unchanged.
        await run(
          "sed",
          [
            "-i",
            "-E",
            "s#http://((archive|security)\\.ubuntu\\.com/ubuntu/?)([[:space:]]|$)#https://\\1\\3#g",
            "/etc/apt/sources.list.d/ubuntu.sources",
          ],
          true,
          5_000,
        );
        await run("apt-get", [...APT_LIMITS, "-o", "APT::Update::Error-Mode=any", "update", "-qq"], true, 55_000);
        await run(
          "apt-get",
          [...APT_LIMITS, "install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"],
          true,
          65_000,
        );
        await checkTools(run);
      }
      await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
    }
  } catch (cause) {
    await sandbox.stop({ signal: AbortSignal.timeout(8_000) }).catch(() => undefined);
    throw new MediaSetupError(cause);
  }
  return sandboxVM(
    sandbox,
    run,
    async () => {
      await sandbox.stop();
    },
    "one-shot",
  );
}

/**
 * The project's named sandbox, booted from the FFmpeg snapshot with no
 * egress. Direct downloads later allow only the Blob store's host, and that
 * stays the only reachable destination. It outlives each operation by
 * KEEP_WARM_MS, then stops and saves its disk. Its next command resumes it
 * with the disk as it was, for up to KEEP_DISK_MS; after that it starts again
 * from the FFmpeg snapshot with an empty disk, so callers re-check staged files.
 */
async function warmSandbox(workspace: string, snapshotId: string): Promise<MediaVM> {
  const { Sandbox } = await import("@vercel/sandbox");
  const name = `lookloop-${hashOf(`${WARM_LAYOUT_VERSION}\0${snapshotId}\0${workspace}`).slice(0, 32)}`;
  const signal = () => AbortSignal.timeout(25_000);
  let sandbox: SandboxInstance;
  try {
    sandbox = await Sandbox.getOrCreate({
      name,
      persistent: true,
      snapshotExpiration: KEEP_DISK_MS,
      keepLastSnapshots: { count: 1 },
      resources: { vcpus: 4 },
      timeout: KEEP_WARM_MS,
      networkPolicy: "deny-all",
      source: { type: "snapshot", snapshotId },
      signal: signal(),
    });
  } catch {
    // Another worker may have created it between our lookup and create.
    sandbox = await Sandbox.get({ name, signal: signal() });
  }
  // Inputs are private: egress may only be none or the Blob store's host.
  // Anything else (e.g. from an older version) is reset to none.
  if (!isRestrictedPolicy(sandbox.networkPolicy)) {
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
    // (same disk, full timeout) rather than risk it ending mid-operation.
    console.warn("LookLoop could not extend the warm sandbox; restarting it.", cause instanceof Error ? cause.message.slice(0, 200) : "");
    await sandbox.stop({ signal: AbortSignal.timeout(15_000) });
    await checkTools(run);
  }
  const timer = setInterval(() => {
    keepAlive().catch(() => undefined);
  }, KEEP_ALIVE_INTERVAL_MS);
  timer.unref?.();
  return sandboxVM(
    sandbox,
    run,
    async () => {
      clearInterval(timer);
      // Restart the idle window from the end of this operation.
      await keepAlive().catch(() => undefined);
    },
    "warm",
  );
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
      console.warn(
        "LookLoop warm media sandbox is unavailable; using a one-shot sandbox.",
        cause instanceof Error ? cause.message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300) : "",
      );
    }
  }
  return oneShotSandbox(snapshotId);
}

const inputFlags = ["-protocol_whitelist", "file,pipe", "-f", "mov"];
const ffFlags = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

/**
 * Runs ffmpeg with machine-readable progress on stdout and reports the share
 * of `outputSec` written so far (0–1). `args` must not write to stdout.
 */
async function ffmpegTracked(vm: MediaVM, args: string[], outputSec: number, onFraction?: (fraction: number) => void) {
  if (!onFraction || !(outputSec > 0)) return void (await vm.run("ffmpeg", args));
  let pending = "";
  await vm.run("ffmpeg", ["-progress", "pipe:1", "-nostats", ...args], text => {
    const lines = (pending + text).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      // `out_time_us`, and `out_time_ms` despite its name, are microseconds.
      const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (match) onFraction(Math.min(1, Number(match[1]) / 1e6 / outputSec));
    }
  });
  onFraction(1);
}
const parseNumber = (n: unknown) => {
  const number = Number(n);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

// Keyed by storage path, which is unique per upload and never overwritten.
const SOURCES_DIR = "sources";
const sourcePath = (clip: SourceClip) => `${SOURCES_DIR}/${hashOf(clip.pathname).slice(0, 32)}.media`;

type Staged = { metadata: ClipMetadata[]; paths: Map<string, string> };

function stagedPath(paths: Staged["paths"], clipId: string) {
  const path = paths.get(clipId);
  if (!path) throw new Error(`Clip ${clipId} was not staged.`);
  return path;
}

/** Deletes least recently used staged sources not in `keep` until `bytes` fit. */
async function makeRoom(vm: MediaVM, bytes: number, keep: Set<string>) {
  const available = async () => Number((await vm.run("df", ["-Pk", SOURCES_DIR])).trim().split("\n").at(-1)?.split(/\s+/)[3]) * 1024;
  let free = await available();
  if (!Number.isFinite(free) || free >= bytes + DISK_HEADROOM_BYTES) return;
  const oldestFirst = (await vm.run("ls", ["-tr", SOURCES_DIR]))
    .split("\n")
    .filter(name => name.endsWith(".media"))
    .map(name => `${SOURCES_DIR}/${name}`)
    .filter(path => !keep.has(path));
  for (const path of oldestFirst) {
    await vm.run("rm", ["-f", "--", path]);
    free = await available();
    if (free >= bytes + DISK_HEADROOM_BYTES) return;
  }
}

// Partial downloads left by an interrupted operation; never mistaken for
// staged sources, but removed so they don't take up disk.
const STALE_PARTIAL_MINUTES = 60;

type StageOptions = Pick<MediaOptions, "progress" | "direct" | "log">;

async function probeClip(vm: MediaVM, clip: MediaSource, path: string): Promise<ClipMetadata> {
  try {
    const probe = JSON.parse(
      await vm.run("ffprobe", [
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
      ]),
    ) as { streams?: Array<{ width?: number; height?: number; duration?: string }>; format?: { duration?: string } };
    const video = probe.streams?.[0];
    const duration = parseNumber(video?.duration) ?? parseNumber(probe.format?.duration);
    if (!video?.width || !video?.height || !duration) throw new Error("Unsupported clip.");
    return { id: clip.id, name: clip.name, pathname: clip.pathname, durationSec: duration, width: video.width, height: video.height };
  } catch {
    throw new UnreadableClipError(clip.name);
  }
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
      keep,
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
