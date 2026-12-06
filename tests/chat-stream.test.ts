import assert from "node:assert/strict";
import test from "node:test";
import type { TextStreamPart, ToolSet } from "ai";
import { toChatChunks } from "../lib/studio/stream";
import { withProgress } from "../lib/studio/tools";

async function collect<T>(iterable: AsyncIterable<T>) {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}
async function* parts(list: unknown[]) { for (const part of list) yield part as TextStreamPart<ToolSet>; }

test("maps reasoning, tool progress and step-separated text onto Chat SDK chunks", async () => {
  const chunks = await collect(toChatChunks(parts([
    { type: "reasoning-delta", id: "r", text: "Looking at the clips" },
    { type: "text-delta", id: "t1", text: "Watching your footage." },
    { type: "finish-step" },
    { type: "tool-input-start", id: "call-1", toolName: "render_edit" },
    { type: "tool-call", toolCallId: "call-1", toolName: "render_edit", input: {} },
    { type: "tool-result", toolCallId: "call-1", toolName: "render_edit", input: {}, output: { status: "running", step: "Cutting shot 1 of 3" }, preliminary: true },
    { type: "tool-result", toolCallId: "call-1", toolName: "render_edit", input: {}, output: { status: "done", durationSec: 15, shots: 3 } },
    { type: "tool-error", toolCallId: "call-2", toolName: "analyze_footage", input: {}, error: new Error("Failed at https://blob.example/secret") },
    { type: "finish-step" },
    { type: "text-delta", id: "t2", text: "Here it is." },
  ]), { render_edit: { running: "Rendering", done: "Rendered", failed: "Render failed" } }));
  assert.deepEqual(chunks[0], { type: "reasoning", text: "Looking at the clips" });
  assert.deepEqual(chunks[1], { type: "markdown_text", text: "Watching your footage." });
  assert.deepEqual(chunks[2], { type: "task_update", id: "call-1", title: "Rendering", status: "pending" });
  assert.deepEqual(chunks[4], { type: "task_update", id: "call-1", title: "Rendering", status: "in_progress", details: "Cutting shot 1 of 3" });
  assert.deepEqual(chunks[5], { type: "task_update", id: "call-1", title: "Rendered", status: "complete", output: "15.0 s · 3 shots" });
  assert.equal(chunks[6].type, "task_update");
  assert.match((chunks[6] as { details: string }).details, /Failed at \[url\]/);
  assert.equal((chunks[6] as { title: string }).title, "Analyze footage failed");
  assert.deepEqual(chunks.slice(7), [{ type: "markdown_text", text: "\n\n" }, { type: "markdown_text", text: "Here it is." }]);
});

test("separates reasoning summary sections", async () => {
  const chunks = await collect(toChatChunks(parts([
    { type: "reasoning-start", id: "a" }, { type: "reasoning-delta", id: "a", text: "**Planning**" }, { type: "reasoning-end", id: "a" },
    { type: "reasoning-start", id: "b" }, { type: "reasoning-delta", id: "b", text: "**Checking**" }, { type: "reasoning-end", id: "b" },
  ])));
  assert.equal(chunks.map(chunk => (chunk as { text: string }).text).join(""), "**Planning**\n\n**Checking**");
});

test("stream errors propagate so the turn fails visibly", async () => {
  await assert.rejects(collect(toChatChunks(parts([{ type: "error", error: new Error("gateway down") }]))), /gateway down/);
});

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
