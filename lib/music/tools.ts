import { z } from "zod";
import { searchTracks, trendingTracks, type MusicTrack } from "./epidemic";
import { describeTrack } from "./soundtrack";

export const findMusicInput = z.object({
  term: z
    .string()
    .min(2)
    .max(200)
    .describe(
      'What the music should feel like, in plain words, from the footage and the cut: e.g. "upbeat confident pop for a fast fashion jump-cut reel".',
    ),
  moods: z
    .array(z.string())
    .max(4)
    .optional()
    .describe("Optional Epidemic Sound mood ids, e.g. happy, laid-back, epic, dreamy, sexy, restless, hopeful."),
  genres: z
    .array(z.string())
    .max(4)
    .optional()
    .describe("Optional Epidemic Sound genre ids, e.g. pop, hip-hop, electronica-and-dance, lo-fi, house."),
  bpmMin: z.number().int().min(40).max(220).optional(),
  bpmMax: z.number().int().min(40).max(220).optional(),
  vocals: z.enum(["none", "any"]).optional().describe('"none" for instrumentals only. Default any.'),
});

export const findMusicDescription =
  "Look up music on Epidemic Sound for the reel: today's trending tracks (Now Trending, Viral Reels) plus catalog matches for your description. " +
  "Free and quick; it downloads nothing. Then pick three distinct tracks and call offer_music.";

export async function findMusic(input: z.infer<typeof findMusicInput>, signal?: AbortSignal) {
  const [trending, matches] = await Promise.all([trendingTracks(signal).catch(() => []), searchTracks({ ...input, limit: 15 }, signal)]);
  const trendingIds = new Set(trending.flatMap(list => list.tracks.map(track => track.trackId)));
  const seen = new Set<string>();
  const unique = (tracks: MusicTrack[]) => tracks.filter(track => !seen.has(track.trackId) && seen.add(track.trackId));
  return {
    matches: unique(matches).map(track => ({ ...describeTrack(track), trending: trendingIds.has(track.trackId) })),
    trending: trending.map(list => ({ collection: list.collection, tracks: unique(list.tracks).slice(0, 15).map(describeTrack) })),
  };
}
