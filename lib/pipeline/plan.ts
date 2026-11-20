import { z } from "zod";
import { overlaps, type TimeWindow } from "./timeline";

export const MIN_REEL_SECONDS = 15;
export const MIN_REEL_SOURCE_CLIPS = 2;
export const MAX_REEL_SECONDS = 30;
export const MAX_SOURCE_SECONDS = 120;

export type SourceClip = {id: string; name: string; pathname: string};
export type ClipMetadata = SourceClip & { durationSec: number; width: number; height: number };
export const reelPlanSchema = z.object({
  title: z.string().min(1).max(64),
  summary: z.string().min(1).max(320),
  decisions: z.array(z.string().min(1).max(180)).min(1).max(5),
  segments: z.array(z.object({
    clipId: z.string(),
    startSec: z.number().min(0),
    endSec: z.number().positive(),
    overlay: z.string().max(36),
    reason: z.string().min(1).max(180),
  })).min(3).max(10),
  caption: z.string().min(1).max(250),
});
export type ReelPlan = z.infer<typeof reelPlanSchema>;

export type ClipCutConstraints = { clipId: string; usableWindows: TimeWindow[]; avoidWindows: TimeWindow[] };

export function validatePlan(input: unknown, clips: ClipMetadata[], constraints?: ClipCutConstraints[]): ReelPlan {
  const plan = reelPlanSchema.parse(input);
  const lookup = new Map(clips.map(c => [c.id, c]));
  const cutConstraints = constraints && new Map(constraints.map(clip => [clip.clipId, clip]));
  let duration = 0;
  const seen = new Map<string, { startSec: number; endSec: number }[]>();
  for (const segment of plan.segments) {
    const clip = lookup.get(segment.clipId);
    if (!clip || segment.endSec > clip.durationSec || segment.endSec - segment.startSec < 0.5) {
      throw new Error("The edit has a missing clip or an out-of-bounds time range.");
    }
    if (cutConstraints) {
      const bounds = cutConstraints.get(clip.id);
      if (!bounds || bounds.avoidWindows.some(window => overlaps(segment, window)) ||
          !bounds.usableWindows.some(window => window.startSec <= segment.startSec && segment.endSec <= window.endSec)) {
        throw new Error(`Cut ${segment.startSec}–${segment.endSec}s of ${segment.clipId} must stay entirely inside one usable window and not overlap any avoid interval.`);
      }
    }
    if (seen.get(clip.id)?.some(s => s.startSec < segment.endSec && s.endSec > segment.startSec)) {
      throw new Error("The edit repeats overlapping footage.");
    }
    seen.set(clip.id, [...(seen.get(clip.id) ?? []), segment]);
    duration += segment.endSec - segment.startSec;
  }
  if (seen.size < MIN_REEL_SOURCE_CLIPS || duration + 1e-6 < MIN_REEL_SECONDS || duration - 1e-6 > MAX_REEL_SECONDS) {
    throw new Error(`The reel needs 15–30 seconds from at least ${MIN_REEL_SOURCE_CLIPS} different clips.`);
  }
  return plan;
}

export function checkClips(clips: ClipMetadata[]) {
  if (clips.length < 3 || clips.length > 6 || new Set(clips.map(c => c.id)).size !== clips.length) {
    throw new Error("Choose three to six different clips.");
  }
  if (clips.reduce((s, c) => s + c.durationSec, 0) < MIN_REEL_SECONDS) {
    throw new Error("Choose clips with at least 15 seconds of footage in total.");
  }
}
