import assert from "node:assert/strict";
import test from "node:test";
import { validatePlan, type ReelPlan } from "../lib/pipeline/plan";
import { mapClipAnalysis, recoverClipObservation } from "../lib/pipeline/vision";

const clips = ["a", "b", "c"].map(id => ({
  id, name: id, pathname: "", durationSec: 8, width: 1080, height: 1920,
}));
const input = {
  description: "Outfit reveal", shotType: "full-look",
  moments: [{ second: 0.4, note: "Fumbling" }, { second: 5, note: "Strong framing" }],
  audio: { kind: "ambience", summary: "Room tone" },
  usableWindows: [{ startSec: -1, endSec: 9 }],
  avoidWindows: [{ startSec: 0, endSec: 0.8, kind: "fumble", reason: "Opening fumble" }],
};
const plan: ReelPlan = {
  title: "Outfit edit", summary: "Original footage", decisions: ["Establish the silhouette."], caption: "Outfit edit",
  segments: clips.map(({ id }) => ({ clipId: id, startSec: 1, endSec: 6, overlay: "", reason: "Stable shot." })),
};

test("normalizes bounds, applies edge padding, and removes moments in rejected footage", () => {
  const timeline = mapClipAnalysis(input, clips[0]);
  assert.deepEqual(timeline.usableWindows, [{ startSec: 0.9, endSec: 8 }]);
  assert.deepEqual(timeline.moments.map(m => m.second), [5]);
  assert.equal(timeline.avoidWindows[0].kind, "fumble");
});

test("rejects a cut crossing a bad interval or lacking explicit usable coverage", () => {
  const timelines = clips.map(c => mapClipAnalysis(input, c));
  assert.deepEqual(validatePlan(plan, clips, timelines), plan);
  const changeFirstCut = (startSec: number, endSec: number) =>
    ({ ...plan, segments: [{ ...plan.segments[0], startSec, endSec }, ...plan.segments.slice(1)] });
  assert.throws(() => validatePlan(changeFirstCut(0.6, 5.6), clips, timelines), /usable window/);
  const withWhip = [mapClipAnalysis({
    ...input, avoidWindows: [...input.avoidWindows, { startSec: 3, endSec: 3.3, kind: "whip", reason: "Abrupt pan" }],
  }, clips[0]), ...timelines.slice(1)];
  assert.throws(() => validatePlan(plan, clips, withWhip), /usable window/);
  const unverified = [{ ...timelines[0], usableWindows: [{ startSec: 1, endSec: 3 }, { startSec: 3.1, endSec: 7 }] },
    ...timelines.slice(1)];
  assert.throws(() => validatePlan(plan, clips, unverified), /usable window/);
  assert.throws(() => validatePlan(plan, clips, timelines.slice(1)), /usable window/);
});

test("recovers transport formatting without weakening rejected ranges", () => {
  const raw = {
    description: "x".repeat(400), shotType: "unknown",
    usableWindows: [{ startSec: "0", endSec: "12" }],
    avoidWindows: [{ startSec: "3.5", endSec: "5", kind: "camera-movement" }],
  };
  const observation = recoverClipObservation(JSON.stringify(raw));
  assert.equal(observation.description.length, 240);
  assert.equal(observation.audio.kind, "uncertain");
  assert.deepEqual(observation.avoidWindows.map(({startSec,endSec,kind}) => ({startSec,endSec,kind})), [{startSec:3.5,endSec:5,kind:"other"}]);
  assert.throws(() => recoverClipObservation(JSON.stringify({...raw, avoidWindows:[{startSec:"unreadable",endSec:5}]})));
});

test("accepts three clean cuts from two sources but not a single source", () => {
  const longerClips = clips.map(clip => ({ ...clip, durationSec: 20 }));
  const timelines = [
    ...longerClips.slice(0, 2).map(clip => mapClipAnalysis({
      ...input, usableWindows: [{ startSec: 0, endSec: 20 }],
      avoidWindows: [...input.avoidWindows, { startSec: 7, endSec: 8, kind: "shake", reason: "Localized shake" }],
    }, clip)),
    mapClipAnalysis({ ...input, usableWindows: [], avoidWindows: [] }, longerClips[2]),
  ];
  const segments = [[0, 1, 6], [1, 1, 6], [0, 9, 14]].map(([clip, startSec, endSec]) =>
    ({ ...plan.segments[0], clipId: longerClips[clip].id, startSec, endSec }));
  assert.deepEqual(validatePlan({ ...plan, segments }, longerClips, timelines).segments, segments);
  assert.throws(() => validatePlan({ ...plan, segments: segments.slice(0, 2) }, longerClips, timelines));
  const singleSource = [{ startSec: 1, endSec: 6 }, { startSec: 9, endSec: 14 }, { startSec: 14, endSec: 19 }]
    .map(range => ({ ...plan.segments[0], ...range }));
  assert.throws(() => validatePlan({ ...plan, segments: singleSource }, longerClips, timelines), /2 different clips/);
});
