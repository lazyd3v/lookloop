import assert from "node:assert/strict";
import test from "node:test";
import { buildReelSpec, reelResultSchema, validateReelSpec } from "../lib/reel-catalog";

const result = reelResultSchema.parse({
  title: "Day to dinner",
  summary: "Start on a full outfit and finish on the details.",
  clips: [{ name: "outfit.mp4", inSeconds: 0.1, outSeconds: 3.4, reason: "Establish the silhouette." }],
  decisions: ["Use the close-up last."],
  caption: "Three ways to style it.",
  videoUrl: "/api/reels/test/video",
  downloadUrl: "/api/reels/test/video?download=1",
});

test("renders an allowed generated order without changing source facts", () => {
  const spec = buildReelSpec(result, ["summary", "video", "timeline", "caption", "decisions"]);
  assert.deepEqual(validateReelSpec(spec, result)?.elements.review.children, ["summary", "video", "timeline", "caption", "decisions"]);
});

test("rejects extraneous nodes, URL props, actions and altered clip timings", () => {
  const make = () => structuredClone(buildReelSpec(result));
  let bad = make();
  bad.elements.extra = { type: "Summary", props: { title: "x", summary: "y" } };
  assert.equal(validateReelSpec(bad, result), null);
  bad = make();
  bad.elements.video.props.href = "https://example.invalid/other.mp4";
  assert.equal(validateReelSpec(bad, result), null);
  bad = make();
  Object.assign(bad.elements.summary, { on: { click: { action: "navigate" } } });
  assert.equal(validateReelSpec(bad, result), null);
  bad = make();
  bad.elements["clip-1"].props.outSeconds = 9;
  assert.equal(validateReelSpec(bad, result), null);
  bad = make();
  bad.elements.review.children?.push("review");
  assert.equal(validateReelSpec(bad, result), null);
});

test("only permits safe internal media paths", () => {
  for (const videoUrl of ["//example.invalid/api/video", "/api/../../page", "/api/%2e%2e/page", "/api/\\example.invalid", "javascript:alert(1)"]) {
    assert.equal(reelResultSchema.safeParse({ ...result, videoUrl }).success, false);
  }
});
