import { z } from "zod";

export const timeWindowSchema = z.object({ startSec: z.number(), endSec: z.number() });
export type TimeWindow = z.infer<typeof timeWindowSchema>;

export function normalizeWindow(window: TimeWindow, duration: number): TimeWindow | undefined {
  const clamp = (value: number) => Math.max(0, Math.min(duration, value));
  const startSec = clamp(window.startSec);
  const endSec = clamp(window.endSec);
  return endSec > startSec ? { startSec, endSec } : undefined;
}

export function unionWindows(windows: TimeWindow[], duration: number): TimeWindow[] {
  const normalized = windows
    .flatMap(window => {
      const range = normalizeWindow(window, duration);
      return range ? [range] : [];
    })
    .sort((a, b) => a.startSec - b.startSec);
  const merged: TimeWindow[] = [];
  for (const window of normalized) {
    const previous = merged.at(-1);
    if (previous && previous.endSec >= window.startSec) previous.endSec = Math.max(previous.endSec, window.endSec);
    else merged.push({ ...window });
  }
  return merged;
}

export function overlaps(a: TimeWindow, b: TimeWindow) {
  return a.startSec < b.endSec && b.startSec < a.endSec;
}

export function cleanWindows(usable: TimeWindow[], avoid: TimeWindow[], duration: number): TimeWindow[] {
  let windows = unionWindows(usable, duration);
  for (const bad of unionWindows(avoid, duration)) {
    windows = windows.flatMap(window =>
      !overlaps(window, bad)
        ? [window]
        : [
            { startSec: window.startSec, endSec: bad.startSec },
            { startSec: bad.endSec, endSec: window.endSec },
          ].filter(candidate => candidate.endSec > candidate.startSec),
    );
  }
  // Round inward: do not let cut time quantization reintroduce a bad frame.
  return windows
    .map(({ startSec, endSec }) => ({
      startSec: Math.ceil(startSec * 1000) / 1000,
      endSec: Math.floor(endSec * 1000) / 1000,
    }))
    .filter(w => w.endSec > w.startSec);
}
