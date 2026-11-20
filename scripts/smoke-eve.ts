// Optional smoke test. It starts a real Gateway-powered Eve session using
// only synthetic observations. Not part of the offline test suite.
import assert from "node:assert/strict";
import { planEdit } from "../lib/agent/editor";
import type { ClipAnalysis } from "../lib/pipeline/vision";

async function main() {
  if (process.env.LOOKLOOP_RUN_LIVE_SMOKE !== "1") {
    throw new Error("Set LOOKLOOP_RUN_LIVE_SMOKE=1 to authorize one live, billable synthetic edit.");
  }
  const observations: Pick<ClipAnalysis, "description" | "moments" | "shotType">[] = [
    { description: "Full shot of a navy blazer over cream trousers", moments: [{ second: 2, note: "Entire silhouette centered" }], shotType: "full-look" },
    { description: "Close shot of navy fabric and a silver button", moments: [{ second: 3, note: "Texture catches sidelight" }], shotType: "detail" },
    { description: "A turn in cream trousers and navy blazer", moments: [{ second: 5, note: "Jacket swings at the end of the turn" }], shotType: "movement" },
  ];
  const clips = observations.map((_, i) => ({
    id: `clip-${i + 1}`, name: `sample-${i + 1}.mp4`, pathname: "",
    durationSec: 8, width: 1080, height: 1920,
  }));
  const visuals = clips.map(({ id: clipId, durationSec, width, height }, i) => ({
    clipId, durationSec, width, height, ...observations[i],
    usableWindows: [{startSec: 0, endSec: durationSec}], avoidWindows: [],
    audio: {kind: "silent" as const, summary: ""},
  }));
  const { plan, layout } = await planEdit({ intent: "Minimal, clean outfit reveal", clips, visuals });
  const duration = plan.segments.reduce((sum, { startSec, endSec }) => sum + endSec - startSec, 0);
  assert(duration >= 15 - 1e-6 && duration <= 30 + 1e-6);
  assert(new Set(plan.segments.map((segment) => segment.clipId)).size >= 2);
  assert(plan.segments.length >= 3);
  assert.equal(new Set(layout).size, 5);
  console.log(`Eve returned a valid ${duration.toFixed(1)} second plan across ${plan.segments.length} cuts.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
