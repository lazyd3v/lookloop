import assert from "node:assert/strict";
import test from "node:test";
import { parseProgress } from "../lib/studio/progress-label";
import { progressLabel, withProgress } from "../lib/studio/progress";

async function collect<T>(iterable: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

test("withProgress yields each reported step before returning the result", async () => {
  const generator = withProgress(async report => {
    report("one");
    await new Promise(resolve => setTimeout(resolve, 5));
    report("two");
    return 42;
  });
  const steps: string[] = [];
  let next = await generator.next();
  while (!next.done) {
    steps.push(next.value.step);
    next = await generator.next();
  }
  assert.deepEqual(steps, ["one", "two"]);
  assert.equal(next.value, 42);
  await assert.rejects(
    collect(
      withProgress(async () => {
        throw new Error("boom");
      }),
    ),
    /boom/,
  );
});

test("progressLabel reads running steps only", () => {
  assert.equal(progressLabel({ status: "running", step: "Cutting shot 2 of 4" }), "Cutting shot 2 of 4");
  assert.equal(progressLabel({ status: "done", renderId: "x" }), undefined);
  assert.equal(progressLabel(null), undefined);
});

test("withProgress carries the percent across steps and only lets it rise below 100", async () => {
  const updates = await collect(
    withProgress(async report => {
      report("Staging");
      report(undefined, 12.7);
      report("Proxy for clip 1");
      report(undefined, 5);
      report(undefined, 12.9);
      report(undefined, 140);
    }),
  );
  assert.deepEqual(updates.map(progressLabel), ["Staging", "Staging · 12%", "Proxy for clip 1 · 12%", "Proxy for clip 1 · 99%"]);
});

test("parseProgress splits a trailing percent from the step", () => {
  assert.deepEqual(parseProgress("Cut 3 of 9 shots · 41%"), { step: "Cut 3 of 9 shots", percent: 41 });
  assert.deepEqual(parseProgress("Rendering “50% off · sale”"), { step: "Rendering “50% off · sale”" });
});
