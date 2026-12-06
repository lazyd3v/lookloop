import assert from "node:assert/strict";
import test from "node:test";
import { checkClips, validatePlan, type ReelPlan } from "../lib/pipeline/plan";
import { joinClipAnalysis, mapClipAnalysis, recoverClipObservation } from "../lib/pipeline/clip-analysis";

const clips = ["a", "b", "c"].map(id => ({
  id,
  name: id,
  pathname: "",
  durationSec: 8,
  width: 1080,
  height: 1920,
}));
const input = {
  description: "Outfit reveal",
  shotType: "full-look",
  moments: [
    { second: 0.4, note: "Fumbling" },
    { second: 5, note: "Strong framing" },
  ],
  audio: { kind: "ambience", summary: "Room tone" },
  usableWindows: [{ startSec: -1, endSec: 9 }],
  avoidWindows: [{ startSec: 0, endSec: 0.8, kind: "fumble", reason: "Opening fumble" }],
};
const plan: ReelPlan = {
  title: "Outfit edit",
  summary: "Original footage",
  decisions: ["Establish the silhouette."],
  caption: "Outfit edit",
  segments: clips.map(({ id }) => ({ clipId: id, startSec: 1, endSec: 6, overlay: "", reason: "Stable shot." })),
};

test("normalizes bounds, applies edge padding, and removes moments in rejected footage", () => {
  const timeline = mapClipAnalysis(input, clips[0]!);
  assert.deepEqual(timeline.usableWindows, [{ startSec: 0.9, endSec: 8 }]);
  assert.deepEqual(
    timeline.moments.map(m => m.second),
    [5],
  );
  assert.equal(timeline.avoidWindows[0]?.kind, "fumble");
});

test("rejects a cut crossing a bad interval or lacking explicit usable coverage", () => {
  const timelines = clips.map(c => mapClipAnalysis(input, c));
  assert.deepEqual(validatePlan(plan, clips, timelines), plan);
  const changeFirstCut = (startSec: number, endSec: number) => ({
    ...plan,
    segments: [{ ...plan.segments[0], startSec, endSec }, ...plan.segments.slice(1)],
  });
  assert.throws(() => validatePlan(changeFirstCut(0.6, 5.6), clips, timelines), /usable window/);
  const withWhip = [
    mapClipAnalysis(
      {
        ...input,
        avoidWindows: [...input.avoidWindows, { startSec: 3, endSec: 3.3, kind: "whip", reason: "Abrupt pan" }],
      },
      clips[0]!,
    ),
    ...timelines.slice(1),
  ];
  assert.throws(() => validatePlan(plan, clips, withWhip), /usable window/);
  const unverified = [
    {
      ...timelines[0]!,
      usableWindows: [
        { startSec: 1, endSec: 3 },
        { startSec: 3.1, endSec: 7 },
      ],
    },
    ...timelines.slice(1),
  ];
  assert.throws(() => validatePlan(plan, clips, unverified), /usable window/);
  assert.throws(() => validatePlan(plan, clips, timelines.slice(1)), /usable window/);
});

test("recovers transport formatting without weakening rejected ranges", () => {
  const raw = {
    description: "x".repeat(400),
    shotType: "unknown",
    usableWindows: [{ startSec: "0", endSec: "12" }],
    avoidWindows: [{ startSec: "3.5", endSec: "5", kind: "camera-movement" }],
  };
  const observation = recoverClipObservation(JSON.stringify(raw));
  assert.equal(observation.description.length, 240);
  assert.equal(observation.audio.kind, "uncertain");
  assert.deepEqual(
    observation.avoidWindows.map(({ startSec, endSec, kind }) => ({ startSec, endSec, kind })),
    [{ startSec: 3.5, endSec: 5, kind: "other" }],
  );
  assert.throws(() => recoverClipObservation(JSON.stringify({ ...raw, avoidWindows: [{ startSec: "unreadable", endSec: 5 }] })));
});

test("accepts clean cuts from one or more sources without a minimum duration", () => {
  const longerClips = clips.map(clip => ({ ...clip, durationSec: 20 }));
  const timelines = [
    ...longerClips.slice(0, 2).map(clip =>
      mapClipAnalysis(
        {
          ...input,
          usableWindows: [{ startSec: 0, endSec: 20 }],
          avoidWindows: [...input.avoidWindows, { startSec: 7, endSec: 8, kind: "shake", reason: "Localized shake" }],
        },
        clip,
      ),
    ),
    mapClipAnalysis({ ...input, usableWindows: [], avoidWindows: [] }, longerClips[2]!),
  ];
  const cuts: [clip: number, startSec: number, endSec: number][] = [
    [0, 1, 6],
    [1, 1, 6],
    [0, 9, 14],
  ];
  const segments = cuts.map(([clip, startSec, endSec]) => ({ ...plan.segments[0], clipId: longerClips[clip]!.id, startSec, endSec }));
  assert.deepEqual(validatePlan({ ...plan, segments }, longerClips, timelines).segments, segments);
  assert.doesNotThrow(() => validatePlan({ ...plan, segments: segments.slice(0, 2) }, longerClips, timelines));
  const singleSource = [
    { startSec: 1, endSec: 6 },
    { startSec: 9, endSec: 14 },
    { startSec: 14, endSec: 19 },
  ].map(range => ({ ...plan.segments[0], ...range }));
  assert.doesNotThrow(() => validatePlan({ ...plan, segments: singleSource }, longerClips.slice(0, 1), timelines));
  assert.doesNotThrow(() => validatePlan({ ...plan, segments: [{ ...singleSource[0], endSec: 1.2 }] }, longerClips, timelines));
  // The third clip has no usable footage, so any cut from it is rejected.
  assert.throws(
    () => validatePlan({ ...plan, segments: [{ ...segments[0], clipId: longerClips[2]!.id }] }, longerClips, timelines),
    /usable window/,
  );
});

test("accepts more than six sources and more than ten cuts without a runtime cap", () => {
  const many = Array.from({ length: 14 }, (_, i) => ({ ...clips[0]!, id: String(i) }));
  checkClips(many);
  assert.throws(() => checkClips([]), /one or more/);
  assert.throws(() => checkClips([many[0]!, many[0]!]), /distinct/);
  const segments = many.map(({ id }) => ({ ...plan.segments[0], clipId: id }));
  assert.deepEqual(validatePlan({ ...plan, segments }, many).segments, segments);
});

test("maps usable and rejected windows back to the full source timeline", () => {
  const source = { ...clips[0]!, durationSec: 16 };
  const first = mapClipAnalysis(input, clips[0]!);
  const second = mapClipAnalysis({ ...input, description: "Second half" }, clips[0]!);
  const combined = joinClipAnalysis(source, [
    { startSec: 0, analysis: first },
    { startSec: 8, analysis: second },
  ]);
  assert.equal(combined.durationSec, 16);
  assert.deepEqual(combined.usableWindows, [
    { startSec: 0.9, endSec: 8 },
    { startSec: 8.9, endSec: 16 },
  ]);
  assert.deepEqual(
    combined.moments.map(m => m.second),
    [5, 13],
  );
  assert.deepEqual(
    combined.avoidWindows.map(({ startSec, endSec }) => [startSec, endSec]),
    [
      [0, 0.9],
      [8, 8.9],
    ],
  );
});
