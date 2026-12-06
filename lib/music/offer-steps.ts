import { FatalError } from "eve/workflow";
import { EpidemicError, trendingTracks, tracksById, type MusicTrack } from "./epidemic";
import { paidDownloadLink, storeTrackAudio } from "./soundtrack";
import { loadProject, saveProject } from "../studio/project";

/**
 * The durable steps of `offer_music`. They run outside the workflow body, so
 * they may use storage and the network; each result is recorded once, so a
 * replay after the creator answers doesn't repeat them (or pay twice).
 */
export type Offered = MusicTrack & { why: string; trending: boolean };

export async function saveOffer(projectId: string, options: { trackId: string; why: string }[]): Promise<Offered[]> {
  "use step";
  const ids = [...new Set(options.map(option => option.trackId))];
  if (ids.length !== 3) throw new FatalError("Offer three different tracks.");
  const [tracks, trending] = await Promise.all([tracksById(ids), trendingTracks().catch(() => [])]);
  const missing = ids.filter(id => !tracks.some(track => track.trackId === id));
  if (missing.length) throw new FatalError(`Unknown trackIds: ${missing.join(", ")}. Use trackIds returned by find_music.`);
  const trendingIds = new Set(trending.flatMap(list => list.tracks.map(track => track.trackId)));
  const offered = tracks.map(track => {
    const option = options.find(option => option.trackId === track.trackId);
    if (!option) throw new FatalError(`Epidemic Sound returned a track that wasn't requested: ${track.trackId}.`);
    return { ...track, why: option.why, trending: trendingIds.has(track.trackId) };
  });
  const project = await loadProject(projectId);
  if (!project) throw new FatalError("This project has no clips yet. Ask the creator to attach clips first.");
  const now = Date.now();
  for (const { trending: _trending, ...track } of offered) project.musicCandidates[track.trackId] = { ...track, offeredAt: now };
  // Keep the most recent offers only.
  const recent = Object.values(project.musicCandidates)
    .sort((a, b) => b.offeredAt - a.offeredAt)
    .slice(0, 60);
  project.musicCandidates = Object.fromEntries(recent.map(track => [track.trackId, track]));
  await saveProject(project);
  return offered;
}

/** The only call that costs Epidemic Sound credits. Returns null for a track stored before. */
export async function requestTrackDownload(trackId: string): Promise<string | null> {
  "use step";
  try {
    return await paidDownloadLink(trackId);
  } catch (error) {
    // Client errors (no credits, no license for this track) won't succeed on retry.
    if (error instanceof EpidemicError && error.status && error.status < 500 && error.status !== 429) throw new FatalError(error.message);
    throw error;
  }
}

export async function storeTrack(trackId: string, url: string) {
  "use step";
  await storeTrackAudio(trackId, url);
}

export async function saveChoice(projectId: string, track: Offered | null) {
  "use step";
  const project = await loadProject(projectId);
  if (!project) throw new FatalError("The project is missing.");
  if (track) {
    const { why: _why, trending: _trending, ...rest } = track;
    project.soundtrack = { ...rest, chosenAt: Date.now() };
  } else {
    project.soundtrack = null;
  }
  await saveProject(project);
}
