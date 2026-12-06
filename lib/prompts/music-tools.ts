// Read by the editor agent: the `find_music` and `offer_music` tool descriptions,
// the longer input field guidance (short field labels stay on the schemas in
// `lib/music/`), the notes on `offer_music` results, and the errors that tell the
// model what to do next. Free of imports: the `offer_music` workflow body uses it.

export const findMusicDescription =
  "Look up music on Epidemic Sound for the reel: today's trending tracks (Now Trending, Viral Reels) plus catalog matches for your description. " +
  "Free and quick; it downloads nothing. Then pick three distinct tracks and call offer_music.";

export const findMusicFieldGuidance = {
  term: 'What the music should feel like, in plain words, from the footage and the cut: e.g. "upbeat confident pop for a fast fashion jump-cut reel".',
  moods: "Optional Epidemic Sound mood ids, e.g. happy, laid-back, epic, dreamy, sexy, restless, hopeful.",
  genres: "Optional Epidemic Sound genre ids, e.g. pop, hip-hop, electronica-and-dance, lo-fi, house.",
};

export const offerMusicDescription =
  "Show the creator three soundtrack options in the chat, each with a preview player, and wait for their pick. " +
  "Downloads only the track they choose (once), and saves it as the project's soundtrack; render_edit then mixes it under the cut. " +
  'The creator may also choose no music, or reply in words instead (e.g. "something calmer"): then find_music again and offer new options.';

export const offerMusicFieldGuidance = {
  options: "Exactly three distinct tracks, best fit first. Mix at least one trending track in when one fits.",
};

/** The `note` on each `offer_music` result. */
export const offerMusicNotes = {
  notAnswered: "The creator didn't pick a track. Don't render with music; carry on with their latest message.",
  noMusic: "The creator chose no music. Render without a soundtrack.",
  repliedInWords:
    "The creator answered in words instead of picking. Act on it: usually find_music again with an adjusted description and offer three new tracks.",
  chosen: "Saved as the project's soundtrack. Call render_edit now; it mixes this track under the cut.",
};

export const offerMusicErrors = {
  notThreeDistinct: "Offer three different tracks.",
  unknownTrackIds: (trackIds: string[]) => `Unknown trackIds: ${trackIds.join(", ")}. Use trackIds returned by find_music.`,
  noProject: "This project has no clips yet. Ask the creator to attach clips first.",
};
