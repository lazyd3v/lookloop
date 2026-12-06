import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { z } from "zod";
import {
  analyzeSources,
  cutKey,
  mixReel,
  renderReel,
  type DirectSource,
  type MediaMode,
  type PreparedClip,
  type Soundtrack,
} from "../pipeline/media";
import { ensureStoredTrack, readStoredTrack } from "../music/soundtrack";
import { validatePlan, type ClipMetadata, type SourceClip } from "../pipeline/plan";
import { analyzeVisuals, resolveAnalysisModel, type ClipAnalysis } from "../pipeline/vision";
import { cutPath, reelPath } from "../server/media-paths";
import { presignedReadUrl, readObject, streamObject, usesBlob, writeObject } from "../server/storage";
import { stageLogger, timed } from "../pipeline/timing";
import { loadProject, saveProject, type Project } from "./project";
import { formatProgress } from "./progress-label";

/** Progress snapshot a tool yields while it works. Only the final yield reaches the model. */
export type ToolProgress = { status: "running"; step: string; percent?: number };
/**
 * Reports a step and/or the overall percent done. An omitted value keeps the
 * last one; the percent only rises and stays below 100 until the tool returns.
 */
export type ProgressReport = (step: string | undefined, percent?: number) => void;

function mediaMode(): { mode: MediaMode; synthetic: boolean; direct?: DirectSource } {
  const local = process.env.VERCEL !== "1" && process.env.LOOKLOOP_LOCAL_FFMPEG === "1";
  return {
    mode: local ? "local" : "sandbox",
    synthetic: local && process.env.LOOKLOOP_SYNTHETIC === "1",
    // The sandbox downloads originals itself with per-file presigned URLs;
    // `loadSource` relays them through this function if that fails.
    ...(!local && usesBlob() && { direct: { presign: (clip, validForMs) => presignedReadUrl(clip.pathname, validForMs) } }),
  };
}

async function loadSource(clip: SourceClip) {
  const data = await streamObject(clip.pathname);
  if (!data?.length) {
    await data?.stream.cancel();
    throw new Error(`“${clip.name}” is missing from storage. Ask the user to attach it again.`);
  }
  return Readable.fromWeb(data.stream as NodeReadableStream<Uint8Array>);
}

/**
 * Runs `work` and yields each progress step it reports as it happens, then
 * returns its result. Lets a tool stream "what's happening right now".
 */
export async function* withProgress<T>(work: (report: ProgressReport) => Promise<T>): AsyncGenerator<ToolProgress, T> {
  const queue: ToolProgress[] = [];
  let wake: (() => void) | undefined;
  let settled = false;
  let step = "";
  let percent: number | undefined;
  const report: ProgressReport = (nextStep, nextPercent) => {
    const rounded = nextPercent === undefined ? percent : Math.max(percent ?? 0, Math.min(99, Math.floor(nextPercent)));
    if ((nextStep ?? step) === step && rounded === percent) return;
    step = nextStep ?? step;
    percent = rounded;
    if (!step) return;
    queue.push({ status: "running", step, ...(percent !== undefined && { percent }) });
    wake?.();
  };
  const outcome = work(report).finally(() => {
    settled = true;
    wake?.();
  });
  outcome.catch(() => {}); // Rethrown below; avoid an unhandled rejection while yielding.
  for (;;) {
    for (let next = queue.shift(); next; next = queue.shift()) yield next;
    if (settled) break;
    await new Promise<void>(resolve => {
      wake = resolve;
    });
    wake = undefined;
  }
  return await outcome;
}

/** Share of a window's analysis time spent making its proxy; the model call takes the rest. */
const PROXY_SHARE = 0.3;

/**
 * Reports analysis progress as a share of the footage seconds processed, so
 * long clips weigh more. A window's proxy encode fills its first share live
 * from ffmpeg; the rest counts once the consumer asks for the next window,
 * i.e. after its model call.
 */
function trackAnalysis(prepared: PreparedClip[], report: ProgressReport): PreparedClip[] {
  const total = prepared.reduce((sum, clip) => sum + clip.durationSec, 0) || 1;
  let done = 0;
  const advance = (seconds: number) => {
    done += seconds;
    report(undefined, (100 * done) / total);
  };
  report(undefined, 0);
  return prepared.map(clip => ({
    ...clip,
    async *analysisParts() {
      let credited = 0;
      const credit = (seconds: number) => {
        if (seconds > credited) {
          advance(seconds - credited);
          credited = seconds;
        }
      };
      for await (const part of clip.analysisParts(seconds => credit(seconds * PROXY_SHARE))) {
        credit(part.durationSec * PROXY_SHARE);
        yield part;
        advance(part.durationSec - credited);
        credited = 0;
      }
    },
  }));
}

async function requireProject(projectId: string): Promise<Project> {
  const project = await loadProject(projectId);
  if (!project) throw new Error("This project has no clips yet. Ask the user to attach video clips with the paperclip button.");
  return project;
}

function syntheticAnalysis(clip: ClipMetadata): ClipAnalysis {
  return {
    clipId: clip.id,
    durationSec: clip.durationSec,
    width: clip.width,
    height: clip.height,
    description: "Synthetic local test footage (no AI analysis ran).",
    shotType: "other",
    moments: [],
    usableWindows: [{ startSec: 0, endSec: clip.durationSec }],
    avoidWindows: [],
    audio: { kind: "uncertain", summary: "" },
  };
}

/** The compact, model-facing view of a clip's analysis. */
function describeForModel(clip: { id: string; name: string }, analysis: ClipAnalysis) {
  return {
    clipId: clip.id,
    fileName: clip.name,
    durationSec: analysis.durationSec,
    orientation: analysis.height > analysis.width ? "portrait" : analysis.height === analysis.width ? "square" : "landscape",
    shotType: analysis.shotType,
    description: analysis.description,
    moments: analysis.moments,
    usableWindows: analysis.usableWindows,
    avoidWindows: analysis.avoidWindows,
    audio: analysis.audio,
  };
}

const segmentInput = z.object({
  clipId: z.string().describe("A clipId returned by analyze_footage."),
  startSec: z.number().min(0).describe("In point in source seconds."),
  endSec: z.number().positive().describe("Out point in source seconds; after startSec."),
  reason: z.string().min(1).max(180).describe("Why this shot is here, in a few words."),
});

export const renderInput = z.object({
  title: z.string().min(1).max(64).describe("Short title for this cut."),
  summary: z.string().min(1).max(320).describe("One or two sentences on what the edit does."),
  segments: z.array(segmentInput).min(1).max(30).optional().describe("Shots in playback order. Required unless fromRenderId is given."),
  fromRenderId: z
    .string()
    .optional()
    .describe(
      "Reuse the exact cut of an earlier render (a renderId from the project state) and change only the music. Give this instead of segments; it takes seconds.",
    ),
  caption: z.string().max(250).optional().describe("Optional social caption."),
  decisions: z.array(z.string().min(1).max(180)).max(5).optional().describe("Optional key editing decisions."),
  music: z.boolean().optional().describe("Mix the project's chosen soundtrack under the cut. Default true when one is chosen."),
  musicStartSec: z
    .number()
    .min(0)
    .optional()
    .describe("Where in the soundtrack the reel starts, in track seconds, e.g. to skip a slow intro. Default 0."),
});

export const analyzeInput = z.object({
  clipIds: z.array(z.string()).optional().describe("Only these clips. Defaults to every clip not analyzed yet."),
  reanalyze: z.boolean().optional().describe("Analyze again even if a result exists."),
});

export const analyzeDescription =
  "Watch the project's attached source clips (video and audio) and log, per clip: shot type, description, notable moments, " +
  "usable windows, windows to avoid (shake, fumbles…) and audio. Run this before planning any cut, and again after new clips are attached. " +
  "Clips analyzed earlier are skipped unless `reanalyze` is true. Takes a minute or more, longer for long footage.";

export async function* analyzeFootage(projectId: string, { clipIds, reanalyze }: z.infer<typeof analyzeInput>, abortSignal?: AbortSignal) {
  const project = await requireProject(projectId);
  const wanted = project.clips.filter(clip => (clipIds ? clipIds.includes(clip.id) : true) && (reanalyze || !project.analysis[clip.id]));
  const unknown = (clipIds ?? []).filter(id => !project.clips.some(clip => clip.id === id));
  if (unknown.length) throw new Error(`Unknown clipIds: ${unknown.join(", ")}. Use the ids from the project state.`);
  if (wanted.length) {
    const { mode, synthetic, direct } = mediaMode();
    const model = resolveAnalysisModel();
    const log = stageLogger("analyze");
    const started = performance.now();
    const analyses = yield* withProgress(async report => {
      return analyzeSources(
        wanted,
        loadSource,
        async prepared => {
          if (synthetic) return prepared.map(syntheticAnalysis);
          report(`Watching ${prepared.length === 1 ? "the clip" : `${prepared.length} clips`} with ${model.replace(/^google\//, "")}`);
          return analyzeVisuals(trackAnalysis(prepared, report), abortSignal, log);
        },
        mode,
        { progress: report, workspace: projectId, direct, log },
      );
    });
    await timed(log, "save", async () => {
      const fresh = await requireProject(projectId);
      for (const analysis of analyses) {
        const clip = fresh.clips.find(c => c.id === analysis.clipId);
        if (clip) fresh.analysis[clip.id] = { ...analysis, name: clip.name, model: synthetic ? "synthetic" : model };
      }
      await saveProject(fresh);
      project.analysis = fresh.analysis;
    });
    log("done", performance.now() - started, { clips: wanted.length });
  }
  yield {
    status: "done" as const,
    analyzedNow: wanted.map(clip => clip.id),
    clips: project.clips.flatMap(clip => {
      const analysis = project.analysis[clip.id];
      return analysis ? [describeForModel(clip, analysis)] : [];
    }),
    notAnalyzed: project.clips.filter(clip => !project.analysis[clip.id]).map(clip => clip.id),
  };
}

export const renderDescription =
  `Cut and render a vertical 9:16 (720×1280) MP4 from analyzed clips and show it in the user's preview panel. ` +
  `Every shot must sit entirely inside one usable window ` +
  `of its clip, must not overlap an avoid window, and must not reuse overlapping footage from the same clip. ` +
  `Source audio is not kept. If the creator picked a soundtrack with offer_music, it is mixed under the cut (looped if short, faded out at the end); ` +
  `otherwise the render is silent. Takes a minute or more. If it fails validation, fix the plan and call it again. ` +
  `To put the soundtrack on an earlier render, change its music or drop it, pass fromRenderId instead of segments: the stored cut is reused, nothing is cut again.`;

/**
 * The stored pictures for `key`, if this cut was rendered before: an earlier
 * silent render of the same shots, or the cut saved beside a render with music.
 */
async function storedCut(project: Project, key: string): Promise<Buffer | null> {
  const silent = project.renders.findLast(render => !render.music && cutKey(render.segments, project.clips) === key);
  for (const path of [...(silent ? [reelPath(silent.id)] : []), cutPath(key)]) {
    const data = await readObject(path).catch(() => null);
    if (data?.length) return Buffer.from(data);
  }
  return null;
}

export async function* renderEdit(projectId: string, input: z.infer<typeof renderInput>, abortSignal?: AbortSignal) {
  const project = await requireProject(projectId);
  const metadata: ClipMetadata[] = [];
  for (const clip of project.clips) {
    const analysis = project.analysis[clip.id];
    if (analysis)
      metadata.push({
        id: clip.id,
        name: clip.name,
        pathname: clip.pathname,
        durationSec: analysis.durationSec,
        width: analysis.width,
        height: analysis.height,
      });
  }
  const base = input.fromRenderId ? project.renders.find(render => render.id === input.fromRenderId) : undefined;
  if (input.fromRenderId && !base) throw new Error("Unknown fromRenderId. Use a renderId from the project state.");
  if (base && input.segments) throw new Error("Give either segments (a new cut) or fromRenderId (reuse that render's cut), not both.");
  const segments = base?.segments ?? input.segments;
  if (!segments) throw new Error("Give the shots as segments, or fromRenderId to reuse an earlier render's cut.");
  const missing = segments.filter(s => !project.analysis[s.clipId]).map(s => s.clipId);
  if (missing.length) throw new Error(`Analyze these clips with analyze_footage first: ${[...new Set(missing)].join(", ")}.`);
  // A reused cut passed these checks when it was made; a later re-analysis must not reject it.
  const constraints = base
    ? undefined
    : Object.values(project.analysis).map(a => ({ clipId: a.clipId, usableWindows: a.usableWindows, avoidWindows: a.avoidWindows }));
  // Renders carry no on-video text.
  const plan = validatePlan(
    {
      title: input.title,
      summary: input.summary,
      segments: segments.map(segment => ({ ...segment, overlay: "" })),
      caption: input.caption ?? base?.caption ?? "",
      decisions: input.decisions ?? base?.decisions ?? [],
    },
    metadata,
    constraints,
  );
  // Project clips carry their upload size, which lets the warm VM verify its staged copies.
  const used = project.clips.filter(clip => plan.segments.some(s => s.clipId === clip.id));
  const { mode, direct } = mediaMode();
  const log = stageLogger("render");
  const started = performance.now();
  const renderId = randomUUID();
  const durationSec = Math.round(plan.segments.reduce((sum, s) => sum + s.endSec - s.startSec, 0) * 100) / 100;
  const chosen = input.music === false ? null : (project.soundtrack ?? null);
  if (input.music === true && !chosen)
    throw new Error("No soundtrack is chosen yet. Use find_music and offer_music first, or render without music.");
  const musicStartSec = chosen ? Math.max(0, input.musicStartSec ?? 0) : 0;
  if (chosen?.lengthSec && musicStartSec > chosen.lengthSec - 3) {
    throw new Error(`musicStartSec must be below ${Math.max(0, chosen.lengthSec - 3)} s; the track is ${chosen.lengthSec} s long.`);
  }
  const key = cutKey(plan.segments, project.clips);
  let reusedCut = false;
  yield* withProgress(async report => {
    abortSignal?.throwIfAborted();
    let soundtrack: Soundtrack | undefined;
    if (chosen) {
      report("Loading the soundtrack", 1);
      let data = await readStoredTrack(chosen.trackId);
      if (!data) {
        // Only if the stored copy was deleted: a new (paid) download.
        await ensureStoredTrack(chosen.trackId);
        data = await readStoredTrack(chosen.trackId);
      }
      if (!data) throw new Error(`The soundtrack “${chosen.title}” could not be loaded. Offer music again or render without it.`);
      soundtrack = { data, extension: "mp3", startSec: musicStartSec };
    }
    // The same shots rendered before need no footage and no cutting: only the music changes.
    const stored = key
      ? await timed(
          log,
          "cut-lookup",
          () => storedCut(project, key),
          cut => ({ found: Boolean(cut) }),
        )
      : null;
    reusedCut = Boolean(stored);
    let bytes: Buffer;
    let newCut: Buffer | undefined;
    if (stored) {
      report("Reusing the earlier cut", 30);
      bytes = soundtrack ? await mixReel(stored, soundtrack, mode, { progress: report, workspace: projectId, log }) : stored;
    } else {
      const rendered = await renderReel(used, plan, loadSource, mode, { progress: report, workspace: projectId, direct, log, soundtrack });
      bytes = rendered.video;
      newCut = rendered.cut;
    }
    report("Saving the render", 98);
    await timed(
      log,
      "save",
      () =>
        Promise.all([
          writeObject(reelPath(renderId), bytes, "video/mp4"),
          // Only a convenience for later renders: never fail this one over it.
          key && newCut ? writeObject(cutPath(key), newCut, "video/mp4", true).catch(() => undefined) : undefined,
        ]),
      { bytes: bytes.length },
    );
  });
  log("done", performance.now() - started, { shots: plan.segments.length, clips: used.length, reusedCut });
  const fresh = await requireProject(projectId);
  fresh.renders.push({
    id: renderId,
    title: plan.title,
    summary: plan.summary,
    caption: plan.caption,
    decisions: plan.decisions,
    segments: plan.segments,
    durationSec,
    createdAt: Date.now(),
    ...(chosen && { music: { trackId: chosen.trackId, title: chosen.title, artist: chosen.artist, startSec: musicStartSec } }),
  });
  await saveProject(fresh);
  yield {
    status: "done" as const,
    renderId,
    durationSec,
    shots: plan.segments.length,
    music: chosen ? `${chosen.title} — ${chosen.artist}` : "none",
    reusedCut,
    note: "The render is now playing in the user's preview panel.",
  };
}

/** Activity text shown in the chat for a tool's progress snapshot or result. */
export function progressLabel(output: unknown): string | undefined {
  const value = output as { status?: string; step?: unknown; percent?: unknown } | null;
  if (value?.status !== "running" || typeof value.step !== "string") return undefined;
  return formatProgress(value.step, typeof value.percent === "number" ? value.percent : undefined);
}
