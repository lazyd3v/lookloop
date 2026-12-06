import { z } from "zod";
import { offerMusicFieldGuidance } from "../prompts/music-tools";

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
    .describe(offerMusicFieldGuidance.options),
});
