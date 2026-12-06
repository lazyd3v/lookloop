// Read by the editor agent: the `analyze_footage` and `render_edit` tool
// descriptions, the longer input field guidance (short field labels stay on the
// schemas in `lib/studio/`), the note on a tool result, and the errors that tell
// the model what to do next. The tools themselves are in `lib/studio/`.

export const analyzeDescription =
  "Watch the project's attached source clips (video and audio) and log, per clip: shot type, description, notable moments, " +
  "usable windows, windows to avoid (shake, fumbles…) and audio. Run this before planning any cut, and again after new clips are attached. " +
  "Clips analyzed earlier are skipped unless `reanalyze` is true. Takes a minute or more, longer for long footage.";

export const analyzeErrors = {
  unknownClipIds: (clipIds: string[]) => `Unknown clipIds: ${clipIds.join(", ")}. Use the ids from the project state.`,
};

export const renderDescription =
  `Cut and render a vertical 9:16 (720×1280) MP4 from analyzed clips and show it in the user's preview panel. ` +
  `Every shot must sit entirely inside one usable window ` +
  `of its clip, must not overlap an avoid window, and must not reuse overlapping footage from the same clip. ` +
  `Source audio is not kept. If the creator picked a soundtrack with offer_music, it is mixed under the cut (looped if short, faded out at the end); ` +
  `otherwise the render is silent. Takes a minute or more. If it fails validation, fix the plan and call it again. ` +
  `To put the soundtrack on an earlier render, change its music or drop it, pass fromRenderId instead of segments: the stored cut is reused, nothing is cut again.`;

export const renderFieldGuidance = {
  fromRenderId:
    "Reuse the exact cut of an earlier render (a renderId from the project state) and change only the music. Give this instead of segments; it takes seconds.",
  musicStartSec: "Where in the soundtrack the reel starts, in track seconds, e.g. to skip a slow intro. Default 0.",
};

export const renderDoneNote = "The render is now playing in the user's preview panel.";

export const renderErrors = {
  unknownFromRenderId: "Unknown fromRenderId. Use a renderId from the project state.",
  segmentsAndFromRenderId: "Give either segments (a new cut) or fromRenderId (reuse that render's cut), not both.",
  noSegments: "Give the shots as segments, or fromRenderId to reuse an earlier render's cut.",
  notAnalyzed: (clipIds: string[]) => `Analyze these clips with analyze_footage first: ${clipIds.join(", ")}.`,
  noSoundtrack: "No soundtrack is chosen yet. Use find_music and offer_music first, or render without music.",
  soundtrackUnavailable: (title: string) => `The soundtrack “${title}” could not be loaded. Offer music again or render without it.`,
};

/** Errors from the setup shared by the studio tools (`lib/studio/tool-setup.ts`, `lib/studio/session.ts`). */
export const studioErrors = {
  noProject: "This project has no clips yet. Ask the user to attach video clips with the paperclip button.",
  clipMissing: (name: string) => `“${name}” is missing from storage. Ask the user to attach it again.`,
  notLinked: "This conversation is not linked to a studio project. Ask the creator to reload the page.",
};
