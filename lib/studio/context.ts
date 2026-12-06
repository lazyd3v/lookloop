import { noClipsContext, projectContextPrompt, soundtrackNone, soundtrackNotChosen } from "../prompts/project-context";
import type { Project } from "./project";

/** Per-turn project state for the agent (sent as eve `clientContext`, never saved to history). */
export function projectContext(project: Project | null) {
  if (!project?.clips.length) return noClipsContext;
  const state = {
    clips: project.clips.map(clip => ({
      clipId: clip.id,
      fileName: clip.name,
      analyzed: Boolean(project.analysis[clip.id]),
      durationSec: project.analysis[clip.id]?.durationSec,
    })),
    soundtrack:
      project.soundtrack === undefined
        ? soundtrackNotChosen
        : project.soundtrack === null
          ? soundtrackNone
          : (({ trackId, title, artist, bpm, lengthSec, moods }) => ({ trackId, title, artist, bpm, lengthSec, moods }))(
              project.soundtrack,
            ),
    // `version` is the "v1, v2…" label the creator sees in the render list.
    renders: project.renders
      .map((render, index) => ({ render, version: index + 1 }))
      .slice(-5)
      .map(({ render, version }) => ({
        version,
        renderId: render.id,
        title: render.title,
        durationSec: render.durationSec,
        music: render.music?.title ?? null,
        segments: render.segments.map(({ clipId, startSec, endSec }) => ({ clipId, startSec, endSec })),
      })),
  };
  const analyses = project.clips.flatMap(clip => {
    const analysis = project.analysis[clip.id];
    if (!analysis) return [];
    const { clipId, durationSec, shotType, description, moments, usableWindows, avoidWindows, audio } = analysis;
    return [{ clipId, durationSec, shotType, description, moments, usableWindows, avoidWindows, audio }];
  });
  return projectContextPrompt(state, analyses);
}
