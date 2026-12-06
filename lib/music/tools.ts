import { z } from "zod";
import { findMusicFieldGuidance } from "../prompts/music-tools";
import { searchTracks, trendingTracks, type MusicTrack } from "./epidemic";
import { describeTrack } from "./soundtrack";

export const findMusicInput = z.object({
  term: z.string().min(2).max(200).describe(findMusicFieldGuidance.term),
  moods: z.array(z.string()).max(4).optional().describe(findMusicFieldGuidance.moods),
  genres: z.array(z.string()).max(4).optional().describe(findMusicFieldGuidance.genres),
  bpmMin: z.number().int().min(40).max(220).optional(),
  bpmMax: z.number().int().min(40).max(220).optional(),
  vocals: z.enum(["none", "any"]).optional().describe('"none" for instrumentals only. Default any.'),
});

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
