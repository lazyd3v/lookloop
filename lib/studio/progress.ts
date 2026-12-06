import { formatProgress } from "./progress-label";

/** Progress snapshot a tool yields while it works. Only the final yield reaches the model. */
export type ToolProgress = { status: "running"; step: string; percent?: number };
/**
 * Reports a step and/or the overall percent done. An omitted value keeps the
 * last one; the percent only rises and stays below 100 until the tool returns.
 */
export type ProgressReport = (step: string | undefined, percent?: number) => void;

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

/** Activity text shown in the chat for a tool's progress snapshot or result. */
export function progressLabel(output: unknown): string | undefined {
  const value = output as { status?: string; step?: unknown; percent?: unknown } | null;
  if (value?.status !== "running" || typeof value.step !== "string") return undefined;
  return formatProgress(value.step, typeof value.percent === "number" ? value.percent : undefined);
}
