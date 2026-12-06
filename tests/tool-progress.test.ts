import assert from "node:assert/strict";
import test from "node:test";
import { progressLabel, withProgress } from "../lib/studio/tools";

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
  while (!next.done) { steps.push(next.value.step); next = await generator.next(); }
  assert.deepEqual(steps, ["one", "two"]);
  assert.equal(next.value, 42);
  await assert.rejects(collect(withProgress(async () => { throw new Error("boom"); })), /boom/);
});

test("progressLabel reads running steps only", () => {
  assert.equal(progressLabel({ status: "running", step: "Cutting shot 2 of 4" }), "Cutting shot 2 of 4");
  assert.equal(progressLabel({ status: "done", renderId: "x" }), undefined);
  assert.equal(progressLabel(null), undefined);
});
