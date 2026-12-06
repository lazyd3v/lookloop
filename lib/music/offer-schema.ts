import { z } from "zod";

/** offer_music's model-facing schema. Kept free of Node.js imports: the workflow body imports it. */
export const offerMusicInput = z.object({
  options: z
    .array(
      z.object({
        trackId: z.string().describe("A trackId from find_music."),
        why: z.string().min(1).max(140).describe("One short sentence for the creator on why this track fits the reel."),
      }),
    )
    .length(3)
    .describe("Exactly three distinct tracks, best fit first. Mix at least one trending track in when one fits."),
});

export const offerMusicDescription =
  "Show the creator three soundtrack options in the chat, each with a preview player, and wait for their pick. " +
  "Downloads only the track they choose (once), and saves it as the project's soundtrack; render_edit then mixes it under the cut. " +
  'The creator may also choose no music, or reply in words instead (e.g. "something calmer"): then find_music again and offer new options.';
