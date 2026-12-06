import { musicPath } from "../server/media-paths";
import { readObject, storedObjectSize, writeObject } from "../server/storage";
import { fetchAudio, requestDownloadLink, type MusicTrack } from "./epidemic";

/**
 * Chosen tracks are stored once, shared by every project, at
 * `music/<trackId>.mp3`. Epidemic Sound charges for every download call, so
 * a track already in storage is never downloaded again.
 */
export async function hasStoredTrack(trackId: string): Promise<boolean> {
  return ((await storedObjectSize(musicPath(trackId))) ?? 0) > 0;
}

/** The paid step: a download link for a track not stored yet. */
export async function paidDownloadLink(trackId: string): Promise<string | null> {
  if (await hasStoredTrack(trackId)) return null;
  return requestDownloadLink(trackId);
}

/** The free step: fetch the audio behind `url` and store it. */
export async function storeTrackAudio(trackId: string, url: string) {
  if (await hasStoredTrack(trackId)) return;
  const data = await fetchAudio(url);
  try {
    await writeObject(musicPath(trackId), data, "audio/mpeg");
  } catch (error) {
    // Another project stored the same track at the same moment.
    if (!(await hasStoredTrack(trackId))) throw error;
  }
}

/** Downloads and stores a track unless it is stored already. Only for repairs outside a workflow. */
export async function ensureStoredTrack(trackId: string) {
  const url = await paidDownloadLink(trackId);
  if (url) await storeTrackAudio(trackId, url);
}

export async function readStoredTrack(trackId: string): Promise<Buffer | null> {
  const data = await readObject(musicPath(trackId));
  return data?.length ? Buffer.from(data) : null;
}

/** The compact view of a track the model reads when choosing music. */
export function describeTrack(track: MusicTrack) {
  return {
    trackId: track.trackId,
    title: track.title,
    artist: track.artist,
    bpm: track.bpm,
    lengthSec: track.lengthSec,
    moods: track.moods.slice(0, 4),
    genres: track.genres.slice(0, 3),
    vocals: track.hasVocals,
  };
}
