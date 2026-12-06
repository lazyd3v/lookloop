import { randomUUID } from "node:crypto";
import { type Attributes, trace } from "@opentelemetry/api";

/** Numbers or short fixed labels only: never file names, URLs or user content. */
export type StageDetail = Record<string, number | string | boolean>;
/** Logs one finished stage: how long it took and when it ended, relative to the operation start. */
export type StageLog = (stage: string, tookMs: number, detail?: StageDetail) => void;

export const noStageLog: StageLog = () => {};

const seconds = (ms: number) => (ms / 1000).toFixed(2);
const formatValue = (value: number | string | boolean) =>
  typeof value === "number" && !Number.isInteger(value) ? value.toFixed(2) : String(value);

const tracer = trace.getTracer("lookloop.pipeline");

/**
 * Records a finished stage as a span under whatever span is active when it is
 * logged: in the agent, the tool call's `execute_tool` span. The span is
 * created after the fact, so it carries the stage's real start and end times
 * without the pipeline having to thread span objects through its calls.
 */
function recordStageSpan(operation: string, id: string, stage: string, tookMs: number, detail: StageDetail | undefined) {
  const end = Date.now();
  const attributes: Attributes = { "lookloop.operation": operation, "lookloop.operation.id": id };
  for (const [key, value] of Object.entries(detail ?? {})) attributes[`lookloop.${key}`] = value;
  tracer.startSpan(`${operation} ${stage}`, { startTime: end - tookMs, attributes }).end(end);
}

/**
 * One line per stage, for comparing runs in production logs:
 * `LookLoop timing op=analyze:1a2b3c4d stage=clip-staged took=12.34s at=20.10s clip=1 bytes=…`
 * Each stage is also recorded as a trace span (see `recordStageSpan`).
 */
export function stageLogger(operation: "analyze" | "render", write: (line: string) => void = console.log): StageLog {
  const id = randomUUID().slice(0, 8);
  const start = performance.now();
  return (stage, tookMs, detail) => {
    recordStageSpan(operation, id, stage, tookMs, detail);
    const extra = detail
      ? Object.entries(detail)
          .map(([key, value]) => ` ${key}=${formatValue(value)}`)
          .join("")
      : "";
    write(
      `LookLoop timing op=${operation}:${id} stage=${stage} took=${seconds(tookMs)}s at=${seconds(performance.now() - start)}s${extra}`,
    );
  };
}

/** Runs `fn` and logs its duration under `stage`. `detail` may be computed from the result. */
export async function timed<T>(
  log: StageLog,
  stage: string,
  fn: () => Promise<T>,
  detail?: StageDetail | ((result: T) => StageDetail),
): Promise<T> {
  const start = performance.now();
  const result = await fn();
  log(stage, performance.now() - start, typeof detail === "function" ? detail(result) : detail);
  return result;
}

/** Megabytes per second, for log details. */
export const mbPerSecond = (bytes: number, ms: number) => (ms > 0 ? bytes / 1e6 / (ms / 1000) : 0);

/**
 * Optional human-readable progress for long media steps, with the operation's
 * overall percent done where this module knows it. Never receives media or paths.
 */
export type MediaProgress = (step: string, percent?: number) => void;
export const noProgress: MediaProgress = () => {};
