import { z } from "zod";
import { overlaps, type TimeWindow } from "./timeline";

export type SourceClip = { id: string; name: string; pathname: string };
export type ClipMetadata = SourceClip & { durationSec: number; width: number; height: number };
export const reelPlanSchema = z.object({
  title: z.string().min(1).max(64),
  summary: z.string().min(1).max(320),
  decisions: z.array(z.string().min(1).max(180)).max(5).default([]),
  segments: z
    .array(
      z.object({
        clipId: z.string(),
        startSec: z.number().min(0),
        endSec: z.number().positive(),
        overlay: z.string().max(36),
        reason: z.string().min(1).max(180),
      }),
    )
    .nonempty(),
  caption: z.string().max(250).default(""),
});
export type ReelPlan = z.output<typeof reelPlanSchema>;
export type ReelPlanInput = z.input<typeof reelPlanSchema>;

export type ClipCutConstraints = { clipId: string; usableWindows: TimeWindow[]; avoidWindows: TimeWindow[] };

export function validatePlan(input: unknown, clips: ClipMetadata[], constraints?: ClipCutConstraints[]): ReelPlan {
  const plan = reelPlanSchema.parse(input);
  const lookup = new Map(clips.map(c => [c.id, c]));
  const cutConstraints = constraints && new Map(constraints.map(clip => [clip.clipId, clip]));
  const seen = new Map<string, { startSec: number; endSec: number }[]>();
  for (const segment of plan.segments) {
    const clip = lookup.get(segment.clipId);
    if (!clip || segment.endSec > clip.durationSec || segment.endSec <= segment.startSec) {
      throw new Error("The edit has a missing clip or an out-of-bounds time range.");
    }
    if (cutConstraints) {
      const bounds = cutConstraints.get(clip.id);
      if (
        !bounds ||
        bounds.avoidWindows.some(window => overlaps(segment, window)) ||
        !bounds.usableWindows.some(window => window.startSec <= segment.startSec && segment.endSec <= window.endSec)
      ) {
        throw new Error(
          `Cut ${segment.startSec}–${segment.endSec}s of ${segment.clipId} must stay entirely inside one usable window and not overlap any avoid interval.`,
        );
      }
    }
    if (seen.get(clip.id)?.some(s => s.startSec < segment.endSec && s.endSec > segment.startSec)) {
      throw new Error("The edit repeats overlapping footage.");
    }
    seen.set(clip.id, [...(seen.get(clip.id) ?? []), segment]);
  }
  return plan;
}

export function checkClips(clips: ClipMetadata[]) {
  if (!clips.length || new Set(clips.map(c => c.id)).size !== clips.length) {
    throw new Error("Choose one or more distinct clips.");
  }
}
