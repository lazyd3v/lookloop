import assert from "node:assert/strict";
import test from "node:test";
import { type Attributes, type SpanOptions, type TimeInput, type Tracer, type TracerProvider, trace } from "@opentelemetry/api";
import { stageLogger } from "../lib/pipeline/timing";

type Recorded = { name: string; options: SpanOptions | undefined; end: TimeInput | undefined };

/** A tracer provider that records the spans started through it; the pipeline's tracer resolves to it lazily. */
function recordSpans(): Recorded[] {
  const spans: Recorded[] = [];
  const noop = trace.wrapSpanContext({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 });
  const tracer = {
    startSpan(name: string, options?: SpanOptions) {
      const span: Recorded = { name, options, end: undefined };
      spans.push(span);
      return Object.assign(Object.create(noop), { end: (time?: TimeInput) => (span.end = time) });
    },
  } as unknown as Tracer;
  const provider: TracerProvider = { getTracer: () => tracer };
  trace.setGlobalTracerProvider(provider);
  return spans;
}

test("each logged stage is also recorded as a span with its timing and details", () => {
  const spans = recordSpans();
  const lines: string[] = [];
  const log = stageLogger("analyze", line => lines.push(line));

  const before = Date.now();
  log("proxy-encoded", 1500, { clip: 1, part: 2, via: "relay", reused: false });
  const after = Date.now();

  assert.equal(lines.length, 1);
  assert.equal(spans.length, 1);
  const [span] = spans;
  assert.equal(span!.name, "analyze proxy-encoded");
  const end = span!.end as number;
  assert.ok(end >= before && end <= after);
  assert.equal(span!.options?.startTime, end - 1500);
  const attributes = span!.options?.attributes as Attributes;
  assert.equal(attributes["lookloop.operation"], "analyze");
  assert.match(String(attributes["lookloop.operation.id"]), /^[0-9a-f]{8}$/);
  assert.equal(attributes["lookloop.clip"], 1);
  assert.equal(attributes["lookloop.part"], 2);
  assert.equal(attributes["lookloop.via"], "relay");
  assert.equal(attributes["lookloop.reused"], false);
  trace.disable();
});
