import { randomUUID } from "node:crypto";
import { z } from "zod";
import { mixReel, renderReel } from "../pipeline/media";
import { ensureStoredTrack, readStoredTrack } from "../music/soundtrack";
import { validatePlan, type ClipMetadata } from "../pipeline/plan";
import { cutKey, type Soundtrack } from "../pipeline/render";
import { cutPath, reelPath } from "../server/media-paths";
import { readObject, writeObject } from "../server/storage";
import { stageLogger, timed } from "../pipeline/timing";
import { saveProject, type Project } from "./project";
import { withProgress } from "./progress";
import { loadSource, mediaMode, requireProject } from "./tool-setup";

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
