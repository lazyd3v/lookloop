import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { tool } from "ai";
import { z } from "zod";
import { analyzeSources, renderReel, type MediaMode } from "../pipeline/media";
import { validatePlan, type ClipMetadata, type SourceClip } from "../pipeline/plan";
import { analyzeVisuals, resolveAnalysisModel, type ClipAnalysis } from "../pipeline/vision";
import { reelPath } from "../server/media-paths";
import { streamObject, writeObject } from "../server/storage";
import { loadProject, saveProject, type Project } from "./project";

/** Progress snapshot a tool yields while it works. Only the final yield reaches the model. */
export type ToolProgress = { status: "running"; step: string };

function mediaMode(): { mode: MediaMode; synthetic: boolean } {
  const local = process.env.VERCEL !== "1" && process.env.LOOKLOOP_LOCAL_FFMPEG === "1";
  return { mode: local ? "local" : "sandbox", synthetic: local && process.env.LOOKLOOP_SYNTHETIC === "1" };
}

async function loadSource(clip: SourceClip) {
  const data = await streamObject(clip.pathname);
  if (!data || !data.length) {
    await data?.stream.cancel();
    throw new Error(`“${clip.name}” is missing from storage. Ask the user to attach it again.`);
  }
  return Readable.fromWeb(data.stream as NodeReadableStream<Uint8Array>);
}

/**
 * Runs `work` and yields each progress step it reports as it happens, then
 * returns its result. Lets a tool stream "what's happening right now".
 */
export async function* withProgress<T>(work: (report: (step: string) => void) => Promise<T>): AsyncGenerator<ToolProgress, T> {
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let settled = false;
  const outcome = work(step => { queue.push(step); wake?.(); })
    .finally(() => { settled = true; wake?.(); });
  outcome.catch(() => {}); // Rethrown below; avoid an unhandled rejection while yielding.
  for (;;) {
    while (queue.length) yield { status: "running", step: queue.shift()! };
    if (settled) break;
    await new Promise<void>(resolve => { wake = resolve; });
    wake = undefined;
  }
  return await outcome;
}

async function requireProject(projectId: string): Promise<Project> {
  const project = await loadProject(projectId);
  if (!project) throw new Error("This project has no clips yet. Ask the user to attach video clips with the paperclip button.");
  return project;
}

function syntheticAnalysis(clip: ClipMetadata): ClipAnalysis {
  return {
    clipId: clip.id, durationSec: clip.durationSec, width: clip.width, height: clip.height,
    description: "Synthetic local test footage (no AI analysis ran).",
    shotType: "other", moments: [],
    usableWindows: [{ startSec: 0, endSec: clip.durationSec }], avoidWindows: [],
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
  overlay: z.string().max(36).describe("Short on-video text, or an empty string for none."),
  reason: z.string().min(1).max(180).describe("Why this shot is here, in a few words."),
});

const renderInput = z.object({
  title: z.string().min(1).max(64).describe("Short title for this cut."),
  summary: z.string().min(1).max(320).describe("One or two sentences on what the edit does."),
  segments: z.array(segmentInput).min(1).max(20).describe("Shots in playback order."),
  caption: z.string().max(250).optional().describe("Optional social caption."),
  decisions: z.array(z.string().min(1).max(180)).max(5).optional().describe("Optional key editing decisions."),
});

export function createStudioTools(projectId: string) {
  return {
    analyze_footage: tool({
      description:
        "Watch the project's attached source clips (video and audio) and log, per clip: shot type, description, notable moments, " +
        "usable windows, windows to avoid (shake, fumbles…) and audio. Run this before planning any cut, and again after new clips are attached. " +
        "Clips analyzed earlier are skipped unless `reanalyze` is true. Takes a minute or more, longer for long footage.",
      inputSchema: z.object({
        clipIds: z.array(z.string()).optional().describe("Only these clips. Defaults to every clip not analyzed yet."),
        reanalyze: z.boolean().optional().describe("Analyze again even if a result exists."),
      }),
      async *execute({ clipIds, reanalyze }, { abortSignal }) {
        const project = await requireProject(projectId);
        const wanted = project.clips.filter(clip =>
          (clipIds ? clipIds.includes(clip.id) : true) && (reanalyze || !project.analysis[clip.id]));
        const unknown = (clipIds ?? []).filter(id => !project.clips.some(clip => clip.id === id));
        if (unknown.length) throw new Error(`Unknown clipIds: ${unknown.join(", ")}. Use the ids from the project state.`);
        if (wanted.length) {
          const { mode, synthetic } = mediaMode();
          const model = resolveAnalysisModel();
          const analyses = yield* withProgress(async report => {
            return analyzeSources(wanted, loadSource, async prepared => {
              if (synthetic) return prepared.map(syntheticAnalysis);
              report(`Watching ${prepared.length === 1 ? "the clip" : `${prepared.length} clips`} with ${model.replace(/^google\//, "")}`);
              return analyzeVisuals(prepared, abortSignal);
            }, mode, report);
          });
          const fresh = await requireProject(projectId);
          for (const analysis of analyses) {
            const clip = fresh.clips.find(c => c.id === analysis.clipId);
            if (clip) fresh.analysis[clip.id] = { ...analysis, name: clip.name, model: synthetic ? "synthetic" : model };
          }
          await saveProject(fresh);
          project.analysis = fresh.analysis;
        }
        yield {
          status: "done" as const,
          analyzedNow: wanted.map(clip => clip.id),
          clips: project.clips.filter(clip => project.analysis[clip.id])
            .map(clip => describeForModel(clip, project.analysis[clip.id])),
          notAnalyzed: project.clips.filter(clip => !project.analysis[clip.id]).map(clip => clip.id),
        };
      },
    }),

    render_edit: tool({
      description:
        `Cut and render a vertical 9:16 (720×1280) MP4 from analyzed clips and show it in the user's preview panel. ` +
        `Every shot must sit entirely inside one usable window ` +
        `of its clip, must not overlap an avoid window, and must not reuse overlapping footage from the same clip. ` +
        `The render is silent (source audio is not kept). Takes a minute or more. If it fails validation, fix the plan and call it again.`,
      inputSchema: renderInput,
      async *execute(input, { abortSignal }) {
        const project = await requireProject(projectId);
        const metadata: ClipMetadata[] = [];
        for (const clip of project.clips) {
          const analysis = project.analysis[clip.id];
          if (analysis) metadata.push({ id: clip.id, name: clip.name, pathname: clip.pathname, durationSec: analysis.durationSec, width: analysis.width, height: analysis.height });
        }
        const missing = input.segments.filter(s => !project.analysis[s.clipId]).map(s => s.clipId);
        if (missing.length) throw new Error(`Analyze these clips with analyze_footage first: ${[...new Set(missing)].join(", ")}.`);
        const constraints = Object.values(project.analysis).map(a => ({ clipId: a.clipId, usableWindows: a.usableWindows, avoidWindows: a.avoidWindows }));
        const plan = validatePlan({ ...input, caption: input.caption ?? "", decisions: input.decisions ?? [] }, metadata, constraints);
        const used = metadata.filter(clip => plan.segments.some(s => s.clipId === clip.id));
        const { mode } = mediaMode();
        const renderId = randomUUID();
        const durationSec = Math.round(plan.segments.reduce((sum, s) => sum + s.endSec - s.startSec, 0) * 100) / 100;
        yield* withProgress(async report => {
          abortSignal?.throwIfAborted();
          const bytes = await renderReel(used, plan, loadSource, mode, report);
          report("Saving the render");
          await writeObject(reelPath(renderId), bytes, "video/mp4");
        });
        const fresh = await requireProject(projectId);
        fresh.renders.push({
          id: renderId, title: plan.title, summary: plan.summary, caption: plan.caption,
          decisions: plan.decisions, segments: plan.segments, durationSec, createdAt: Date.now(),
        });
        await saveProject(fresh);
        yield {
          status: "done" as const,
          renderId, durationSec, shots: plan.segments.length,
          note: "The render is now playing in the user's preview panel.",
        };
      },
    }),
  };
}

export type StudioTools = ReturnType<typeof createStudioTools>;

/** Human-readable activity titles for the chat, by tool name. */
export const toolTitles: Record<string, { running: string; done: string; failed: string }> = {
  analyze_footage: { running: "Analyzing footage", done: "Analyzed footage", failed: "Footage analysis failed" },
  render_edit: { running: "Rendering the edit", done: "Rendered the edit", failed: "Render failed" },
};
