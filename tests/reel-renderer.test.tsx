import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReelReview } from "../app/reel-review";
import { buildReelSpec, type ReelResult } from "../lib/reel-catalog";

test("the json-render registry renders trusted preview, download, timeline and note components", () => {
  const input: ReelResult = {
    title: "A street-style edit", summary: "A wide shot leads into the details.",
    clips: [{name:"coat.mp4", inSeconds:1.5, outSeconds:10.1, reason:"Show the pattern."}],
    decisions: ["Cut on movement."], caption: "Coat season.",
    videoUrl: "/api/reels/test/video", downloadUrl: "/api/reels/test/video?download=1",
  };
  input.uiSpec = buildReelSpec(input, ["summary", "video", "decisions", "timeline", "caption"]);
  const html = renderToStaticMarkup(<ReelReview result={input} />);
  assert.match(html, /<video[^>]+src="\/api\/reels\/test\/video"/);
  assert.match(html, /href="\/api\/reels\/test\/video\?download=1" download="lookloop-reel.mp4"/);
  assert.match(html, /0:01\.5–0:10\.1/);
  assert.match(html, /Cut on movement/);
  assert.match(html, /Coat season/);
  assert(html.indexOf("A street-style edit") < html.indexOf("<video"));
});
