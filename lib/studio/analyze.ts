import { z } from "zod";
import type { PreparedClip } from "../pipeline/analysis-proxies";
import { analyzeSources } from "../pipeline/media";
import type { ClipMetadata } from "../pipeline/plan";
import type { ClipAnalysis } from "../pipeline/clip-analysis";
import { analyzeVisuals, resolveAnalysisModel } from "../pipeline/vision";
import { stageLogger, timed } from "../pipeline/timing";
import { saveProject } from "./project";
import { withProgress, type ProgressReport } from "./progress";
import { loadSource, mediaMode, requireProject } from "./tool-setup";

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
