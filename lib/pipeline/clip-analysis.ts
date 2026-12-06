// What the vision model reports about a clip: the schema it must answer in,
// recovery of near-miss answers, and mapping onto clip and window timing.
import { z } from "zod";
import type { ClipMetadata } from "./plan";
import { cleanWindows, normalizeWindow, timeWindowSchema } from "./timeline";

// Per analysis window (up to 120 s): enough beats to cut a fast edit from.
const MAX_MOMENTS = 16;

export const clipVisionSchema = z.object({
  description: z.string().min(1).max(240),
  shotType: z.enum(["full-look", "detail", "movement", "transition", "other"]),
  moments: z
    .array(
      z.object({
        second: z.number(),
        note: z.string().min(1).max(120),
      }),
    )
    .max(MAX_MOMENTS),
  usableWindows: z.array(timeWindowSchema).max(14),
  avoidWindows: z
    .array(
      timeWindowSchema.extend({
        kind: z.enum(["shake", "fumble", "whip", "focus", "obstructed", "setup", "other"]),
        reason: z.string().min(1).max(100),
      }),
    )
    .max(16),
  audio: z.object({
    kind: z.enum(["silent", "speech", "music", "ambience", "mixed", "uncertain"]),
    summary: z.string().max(120),
  }),
});

export type ClipObservation = z.infer<typeof clipVisionSchema>;
export type ClipAnalysis = ClipObservation & {
  clipId: string;
  durationSec: number;
  width: number;
  height: number;
};

// Some providers return valid JSON but ignore cosmetic schema limits. Reuse
// that same response rather than spending on another inference. Be strict
// about timing: never invent or silently drop a malformed avoid interval.
export function recoverClipObservation(text: string): ClipObservation {
  const raw = z
    .object({
      description: z.unknown().optional(),
      shotType: z.unknown().optional(),
      moments: z.array(z.unknown()).optional(),
      usableWindows: z.array(z.unknown()).max(96),
      avoidWindows: z.array(z.unknown()).max(96),
      audio: z.object({ kind: z.unknown().optional(), summary: z.unknown().optional() }).optional(),
    })
    .parse(JSON.parse(text));
  const shortText = (value: unknown, max: number, fallback: string) =>
    (typeof value === "string" ? value.trim().slice(0, max) : "") || fallback;
  const numeric = z
    .union([
      z.number(),
      z
        .string()
        .trim()
        .regex(/^-?\d+(?:\.\d+)?$/)
        .transform(Number),
    ])
    .pipe(z.number());
  const range = z.object({ startSec: numeric, endSec: numeric });
  const rejectRange = range.extend({ kind: z.unknown().optional(), reason: z.unknown().optional() });
  const rejected = raw.avoidWindows.map(value => {
    const item = rejectRange.parse(value);
    const kind = clipVisionSchema.shape.avoidWindows.element.shape.kind.safeParse(item.kind);
    return { ...item, kind: kind.success ? kind.data : ("other" as const), reason: shortText(item.reason, 100, "Marked unsuitable.") };
  });
  // Preserve safety even with too many ranges: replace them with a single
  // enclosing interval, which may remove extra footage but cannot add bad cuts.
  const avoidWindows =
    rejected.length <= 16
      ? rejected
      : [
          {
            startSec: Math.min(...rejected.map(w => w.startSec)),
            endSec: Math.max(...rejected.map(w => w.endSec)),
            kind: "other" as const,
            reason: "Multiple unsuitable moments.",
          },
        ];
  const moment = z.object({ second: numeric, note: z.unknown().optional() });
  const shot = clipVisionSchema.shape.shotType.safeParse(raw.shotType);
  const audio = clipVisionSchema.shape.audio.shape.kind.safeParse(raw.audio?.kind);
  return clipVisionSchema.parse({
    description: shortText(raw.description, 240, "Source video."),
    shotType: shot.success ? shot.data : "other",
    moments: (raw.moments ?? []).slice(0, MAX_MOMENTS).flatMap(value => {
      const item = moment.safeParse(value);
      return item.success ? [{ second: item.data.second, note: shortText(item.data.note, 120, "Notable frame.") }] : [];
    }),
    usableWindows: raw.usableWindows.slice(0, 14).map(value => range.parse(value)),
    avoidWindows,
    audio: { kind: audio.success ? audio.data : "uncertain", summary: shortText(raw.audio?.summary, 120, "") },
  });
}

export function mapClipAnalysis(raw: unknown, clip: ClipMetadata): ClipAnalysis {
  const result = clipVisionSchema.parse(raw);
  const avoidWindows = result.avoidWindows.flatMap(entry => {
    const timing = normalizeWindow(entry, clip.durationSec);
    if (!timing) return [];
    // Pad a tenth of a second at each edge for model timestamp tolerance and
    // the renderer's 30fps frame rounding. Explicitly rejected footage wins.
    return [
      {
        startSec: Math.max(0, Math.floor((timing.startSec - 0.1) * 1000) / 1000),
        endSec: Math.min(clip.durationSec, Math.ceil((timing.endSec + 0.1) * 1000) / 1000),
        kind: entry.kind,
        reason: entry.reason,
      },
    ];
  });
  const usableWindows = cleanWindows(result.usableWindows, avoidWindows, clip.durationSec);
  return {
    ...result,
    clipId: clip.id,
    durationSec: clip.durationSec,
    width: clip.width,
    height: clip.height,
    usableWindows,
    avoidWindows,
    moments: result.moments.filter(({ second }) => usableWindows.some(w => second >= w.startSec && second <= w.endSec)),
  };
}

export function joinClipAnalysis(clip: ClipMetadata, parts: { startSec: number; analysis: ClipAnalysis }[]): ClipAnalysis {
  const [firstPart] = parts;
  if (!firstPart) throw new Error("Missing analysis for this clip.");
  const first = firstPart.analysis;
  if (parts.length === 1 && firstPart.startSec === 0 && first.durationSec === clip.durationSec) return first;
  const shift = <T extends { startSec: number; endSec: number }>(window: T, offset: number): T => ({
    ...window,
    startSec: window.startSec + offset,
    endSec: window.endSec + offset,
  });
  const avoidWindows = parts.flatMap(({ startSec, analysis }) => analysis.avoidWindows.map(w => shift(w, startSec)));
  const usableWindows = cleanWindows(
    parts.flatMap(({ startSec, analysis }) => analysis.usableWindows.map(w => shift(w, startSec))),
    avoidWindows,
    clip.durationSec,
  );
  return {
    ...first,
    durationSec: clip.durationSec,
    description: [...new Set(parts.map(({ analysis }) => analysis.description))].join(" "),
    audio: {
      kind: parts.every(({ analysis }) => analysis.audio.kind === first.audio.kind) ? first.audio.kind : "mixed",
      summary: [...new Set(parts.map(({ analysis }) => analysis.audio.summary).filter(Boolean))].join(" "),
    },
    avoidWindows,
    usableWindows,
    moments: parts
      .flatMap(({ startSec, analysis }) =>
        analysis.moments.map(moment => ({
          ...moment,
          second: moment.second + startSec,
        })),
      )
      .filter(({ second }) => usableWindows.some(w => second >= w.startSec && second <= w.endSec)),
  };
}
