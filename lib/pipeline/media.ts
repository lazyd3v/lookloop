import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  checkClips, MAX_SOURCE_BYTES, MAX_SOURCE_SECONDS, validatePlan,
  type ClipMetadata, type ReelPlan, type SourceClip,
} from "./plan";

const exec = promisify(execFile);

type MediaVM = {
  run: (program: string, args: string[]) => Promise<string>;
  read: (file: string) => Promise<Buffer>;
  write: (file: string, data: Buffer) => Promise<void>;
  stop: () => Promise<void>;
};
type LoadSource = (source: SourceClip) => Promise<Buffer>;
type Mode = "sandbox" | "local";
export type Sample = { second: number; image: Buffer };
export type PreparedClip = ClipMetadata & { samples: Sample[] };

async function createMediaVM(mode: Mode): Promise<MediaVM> {
  if (mode === "local") {
    if (process.env.VERCEL) throw new Error("Local media execution is disabled on Vercel.");
    const dir = await mkdtemp(join(tmpdir(), "lookloop-"));
    return {
      async run(program, args) {
        return (await exec(program, args, { cwd: dir, timeout: 90_000 })).stdout;
      },
      read: (file) => readFile(join(dir, file)),
      write: (file, data) => writeFile(join(dir, file), data),
      stop: () => rm(dir, { force: true, recursive: true }),
    };
  }

  const { Sandbox } = await import("@vercel/sandbox");
  const sandbox = await Sandbox.create({
    persistent: false,
    resources: { vcpus: 2 },
    timeout: 295_000,
    networkPolicy: "allow-all",
  });
  const run = async (program: string, args: string[], sudo = false) => {
    const command = await sandbox.runCommand({ cmd: program, args, sudo });
    if (command.exitCode !== 0) {
      if (program === "apt-get") console.error("LookLoop FFmpeg installation:", (await command.stderr()).replace(/https?:\/\/\S+/gi, "[url]").slice(-700));
      throw new Error(`Sandbox ${program} exited with code ${command.exitCode}.`);
    }
    return command.stdout();
  };
  try {
    try { await run("ffmpeg", ["-version"]); }
    catch {
      await run("apt-get", ["update", "-qq"], true);
      await run("apt-get", ["install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"], true);
    }
    await sandbox.update({ networkPolicy: "deny-all" });
  } catch (error) {
    await sandbox.stop().catch(() => undefined);
    throw error;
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

async function stageClips(vm: MediaVM, clips: SourceClip[], load: LoadSource): Promise<ClipMetadata[]> {
  const output: ClipMetadata[] = [];
  for (const [i, clip] of clips.entries()) {
    const buffer = await load(clip);
    if (!buffer.length || buffer.length > MAX_SOURCE_BYTES) {
      throw new Error("Each clip must be at most 100 MB.");
    }
    const path = inputName(i);
    try {
      await vm.write(path, buffer);
      const probe = JSON.parse(await vm.run("ffprobe", [
        "-v", "error", ...inputFlags, "-select_streams", "v:0",
        "-show_entries", "stream=width,height,duration:format=duration", "-of", "json", path,
      ])) as { streams?: Array<{width?: number; height?: number; duration?: string}>; format?: {duration?:string} };
      const video = probe.streams?.[0];
      const duration = parseNumber(video?.duration) ?? parseNumber(probe.format?.duration);
      if (!video?.width || !video?.height || !duration || duration > MAX_SOURCE_SECONDS ||
          video.width * video.height > 9_437_184 || duration < 0.5) throw new Error("Unsupported clip.");
      output.push({ ...clip, durationSec: Math.floor(duration * 1000) / 1000, width: video.width, height: video.height });
    } catch {
      throw new Error(`“${clip.name}” couldn’t be decoded. Use an MP4 or MOV clip under 2 minutes and at most 4K.`);
    }
  }
  checkClips(output);
  return output;
}

async function sampleStage(vm: MediaVM, metadata: ClipMetadata[]): Promise<PreparedClip[]> {
  return Promise.all(metadata.map(async (clip, i) => {
    const samples: Sample[] = [];
    for (const fraction of [0.12, 0.46, 0.8]) {
      const second = Number((clip.durationSec * fraction).toFixed(3));
      const out = `frame-${i}-${samples.length}.jpg`;
      // Bound thumbnail work and delegate orientation to ffmpeg metadata autorotation.
      await vm.run("ffmpeg", [
        ...ffFlags, "-ss", second.toFixed(3), "-threads", "2", ...inputFlags, "-i", inputName(i),
        "-map", "0:v:0", "-frames:v", "1", "-vf", "scale=360:480:force_original_aspect_ratio=decrease:force_divisible_by=2",
        "-filter_threads", "1", "-q:v", "4", "-threads", "1", out,
      ]);
      samples.push({ second, image: await vm.read(out) });
    }
    return { ...clip, samples };
  }));
}

async function renderStage(vm: MediaVM, metadata: ClipMetadata[], plan: ReelPlan): Promise<Buffer> {
  const validated = validatePlan(plan, metadata);
  const parts: string[] = [];
  let timelineSec = 0;
  let timelineFrames = 0;
  for (const [i, segment] of validated.segments.entries()) {
    const sourceIndex = metadata.findIndex(c => c.id === segment.clipId);
    timelineSec += segment.endSec - segment.startSec;
    const nextFrame = Math.round(timelineSec * 30);
    const frames = nextFrame - timelineFrames;
    timelineFrames = nextFrame;
    const filter = [
      "scale=720:1280:force_original_aspect_ratio=decrease:force_divisible_by=2",
      "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x181818", "setsar=1", "fps=30",
      "tpad=stop_mode=clone:stop_duration=0.15",
    ];
    const text = segment.overlay.trim().replace(/[\r\n\t]/g, " ");
    if (text) {
      const overlayFile = `overlay-${i}.txt`;
      await vm.write(overlayFile, Buffer.from(text, "utf8"));
      // No model text is interpolated into a command or interpreted as drawtext directives.
      filter.push(`drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:textfile=${overlayFile}:expansion=none:fontsize=${Math.min(32, Math.floor(625 / Math.max(1, text.length * 0.95)))}:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=18:x=(w-tw)/2:y=h*0.78`);
    }
    const out = `part-${i}.mp4`;
    await vm.run("ffmpeg", [
      ...ffFlags, "-ss", segment.startSec.toFixed(3), "-threads", "2", ...inputFlags, "-i", inputName(sourceIndex),
      "-frames:v", String(frames), "-map", "0:v:0", "-an", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1",
      "-filter_threads", "1", "-vf", filter.join(","), "-c:v", "libx264", "-threads", "2",
      "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p", out,
    ]);
    parts.push(out);
  }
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

export async function sampleSources(clips: SourceClip[], load: LoadSource, mode: Mode = "sandbox"): Promise<PreparedClip[]> {
  return withMediaVM(mode, async vm => sampleStage(vm, await stageClips(vm, clips, load)));
}

export async function renderReel(clips: SourceClip[], plan: ReelPlan, load: LoadSource, mode: Mode = "sandbox"): Promise<Buffer> {
  return withMediaVM(mode, async vm => renderStage(vm, await stageClips(vm, clips, load), plan));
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
    const plan = validatePlan(await createPlan(await sampleStage(vm, metadata)), metadata);
    return { plan, video: await renderStage(vm, metadata, plan) };
  });
}
