import { z } from "zod";

/**
 * A small server-side client for Epidemic Sound's partner API
 * (https://developers.epidemicsound.com/docs/). The API key goes directly in
 * a Bearer header; it never reaches the browser or the media sandbox.
 *
 * Costs: search, collections and metadata are free (they only count toward
 * the daily request limit). Previews (`/stream`) are free on paid plans and
 * 100 credits each on the Free plan. Each `/download` call costs 1,000
 * credits, even for a track downloaded before, so callers download a track
 * at most once and keep the file (see `lib/music/soundtrack.ts`).
 */
const BASE_URL = "https://api.epidemicsound.com";

/** Collections that stand for "what's trending now", in order of preference. */
const TRENDING_COLLECTIONS = ["Now Trending", "Viral Reels"];

/** The docs allow caching tracks and collections for up to 60 minutes. */
const CACHE_MS = 55 * 60_000;

export class EpidemicError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function apiKey() {
  const key = process.env.EPIDEMIC_SOUND_API_KEY?.trim();
  if (!key) throw new EpidemicError("Music search is not configured (EPIDEMIC_SOUND_API_KEY is missing).");
  return key;
}

const trackSchema = z.object({
  id: z.string(),
  title: z.string(),
  mainArtists: z.array(z.string()).default([]),
  featuredArtists: z.array(z.string()).default([]),
  bpm: z.number().nullish(),
  length: z.number().nullish(),
  moods: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  genres: z.array(z.object({ id: z.string(), name: z.string() })).default([]),
  images: z.record(z.string(), z.string()).nullish(),
  hasVocals: z.boolean().nullish(),
  isExplicit: z.boolean().nullish(),
});
type RawTrack = z.infer<typeof trackSchema>;

/** What LookLoop keeps about a track: enough to pick, show and credit it. */
export type MusicTrack = {
  trackId: string;
  title: string;
  artist: string;
  bpm?: number;
  lengthSec?: number;
  moods: string[];
  genres: string[];
  hasVocals?: boolean;
  explicit?: boolean;
  coverUrl?: string;
};

function toTrack(raw: RawTrack): MusicTrack {
  return {
    trackId: raw.id,
    title: raw.title,
    artist: [...raw.mainArtists, ...raw.featuredArtists].join(", ") || "Epidemic Sound",
    ...(raw.bpm ? { bpm: raw.bpm } : {}),
    ...(raw.length ? { lengthSec: raw.length } : {}),
    moods: raw.moods.map(mood => mood.name),
    genres: raw.genres.map(genre => genre.name),
    ...(typeof raw.hasVocals === "boolean" ? { hasVocals: raw.hasVocals } : {}),
    ...(typeof raw.isExplicit === "boolean" ? { explicit: raw.isExplicit } : {}),
    ...(raw.images?.S || raw.images?.default ? { coverUrl: raw.images.S ?? raw.images.default } : {}),
  };
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * One GET against the API. Array params repeat their key (`mood=a&mood=b`),
 * which is the only array form the API accepts. 429 and 5xx answers are
 * retried a few times, honoring `Retry-After`.
 */
async function apiGet(
  path: string,
  params: Record<string, string | number | string[] | undefined> = {},
  signal?: AbortSignal,
): Promise<unknown> {
  const url = new URL(path, BASE_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item));
  }
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey()}`, accept: "application/json" },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
    });
    if (response.ok) return response.json();
    const retryable = response.status === 429 || response.status >= 500;
    if (retryable && attempt < 3) {
      const after = Number(response.headers.get("retry-after"));
      await wait(Number.isFinite(after) && after > 0 ? Math.min(after, 10) * 1000 : 250 * 2 ** attempt, signal);
      continue;
    }
    const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
    const detail = typeof body?.message === "string" ? body.message.slice(0, 200) : response.statusText;
    throw new EpidemicError(
      response.status === 402
        ? "The Epidemic Sound account is out of credits."
        : response.status === 401 || response.status === 403
          ? "Epidemic Sound rejected the API key."
          : response.status === 429
            ? "Epidemic Sound's request limit is reached; try again later."
            : `Epidemic Sound request failed (${response.status}): ${detail}`,
      response.status,
    );
  }
}

const cache = new Map<string, { until: number; value: Promise<unknown> }>();
function cached<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && hit.until > Date.now()) return hit.value as Promise<T>;
  const value = load();
  cache.set(key, { until: Date.now() + ttlMs, value });
  value.catch(() => cache.delete(key));
  return value;
}

const collectionsSchema = z.object({ collections: z.array(z.object({ id: z.string(), name: z.string() })) });
const tracksSchema = z.object({ tracks: z.array(z.unknown()) });

function parseTracks(body: unknown): MusicTrack[] {
  // Skip single malformed entries rather than failing the whole list.
  // Lists come wrapped in `{ tracks }`; the metadata endpoint returns a bare array.
  const items = Array.isArray(body) ? body : tracksSchema.parse(body).tracks;
  return items.flatMap(item => {
    const track = trackSchema.safeParse(item);
    return track.success ? [toTrack(track.data)] : [];
  });
}

/** Tracks from Epidemic Sound's daily-refreshed trending collections. Free. */
export function trendingTracks(signal?: AbortSignal): Promise<{ collection: string; tracks: MusicTrack[] }[]> {
  return cached("trending", CACHE_MS, async () => {
    const { collections } = collectionsSchema.parse(await apiGet("/v0/collections", { limit: 20, excludeField: "tracks" }, signal));
    const wanted = TRENDING_COLLECTIONS.flatMap(name => collections.filter(c => c.name.toLowerCase() === name.toLowerCase()));
    return Promise.all(
      wanted.map(async ({ id, name }) => ({
        collection: name,
        tracks: parseTracks(await apiGet(`/v0/collections/${encodeURIComponent(id)}`, { limit: 30 }, signal)),
      })),
    );
  });
}

export type MusicQuery = {
  term?: string;
  moods?: string[];
  genres?: string[];
  bpmMin?: number;
  bpmMax?: number;
  vocals?: "none" | "any";
  limit?: number;
};

/** Semantic search of the catalog, most relevant first. Free. */
export function searchTracks(query: MusicQuery, signal?: AbortSignal): Promise<MusicTrack[]> {
  const params = {
    term: query.term?.slice(0, 500) || undefined,
    mood: query.moods?.length ? query.moods : undefined,
    genre: query.genres?.length ? query.genres : undefined,
    bpmMin: query.bpmMin,
    bpmMax: query.bpmMax,
    vocalType: query.vocals === "none" ? "NONE" : undefined,
    filterBehaviour: "anyOf",
    sort: query.term ? "Relevance" : "Popularity",
    order: "desc",
    limit: Math.min(60, query.limit ?? 20),
  };
  return cached(`search:${JSON.stringify(params)}`, CACHE_MS, async () => parseTracks(await apiGet("/v0/tracks/search", params, signal)));
}

/** Current metadata for specific tracks, in the order given. Free. */
export async function tracksById(trackIds: string[], signal?: AbortSignal): Promise<MusicTrack[]> {
  if (!trackIds.length) return [];
  const found = parseTracks(await apiGet("/v0/tracks/metadata", { trackId: trackIds }, signal));
  return trackIds.flatMap(id => found.filter(track => track.trackId === id));
}

const linkSchema = z.object({ url: z.string().url(), expires: z.string().optional() });

/**
 * A short-lived HLS (.m3u8) preview of the whole track for the browser to
 * play. Free on paid plans; 100 credits on Free. Cached until shortly before
 * it expires, so replaying a preview doesn't cost another call.
 */
export function previewUrl(trackId: string, signal?: AbortSignal): Promise<string> {
  return cached(
    `preview:${trackId}`,
    6 * 60 * 60_000,
    async () => linkSchema.parse(await apiGet(`/v0/tracks/${encodeURIComponent(trackId)}/stream`, {}, signal)).url,
  );
}

/**
 * Asks for a download link to the full licensed MP3 (320 kbps). COSTS 1,000
 * CREDITS PER CALL, even for a track downloaded before, so only
 * `lib/music/soundtrack.ts` calls this, once per chosen track. The link is
 * valid for about an hour; fetching it is free (see `fetchAudio`).
 */
export async function requestDownloadLink(trackId: string, signal?: AbortSignal): Promise<string> {
  return linkSchema.parse(await apiGet(`/v0/tracks/${encodeURIComponent(trackId)}/download`, { format: "mp3", quality: "high" }, signal))
    .url;
}

/** Fetches the audio behind a download link. Free, so it retries generously. */
export async function fetchAudio(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  // Epidemic's audio CDN can answer 406 from its firewall for a moment.
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
    if (response.ok) {
      const data = new Uint8Array(await response.arrayBuffer());
      if (data.length < 10_000) throw new EpidemicError("Epidemic Sound returned an empty audio file.");
      return data;
    }
    if (attempt >= 4 || ![406, 429, 500, 502, 503, 504].includes(response.status)) {
      throw new EpidemicError(`Downloading the track failed (${response.status}).`, response.status);
    }
    await wait(2000 * 2 ** attempt, signal);
  }
}

/**
 * Reports that a creator exported a video using these tracks, as Epidemic
 * Sound asks partners to. Best effort: a failure never blocks the export.
 */
export async function reportExport(trackIds: string[], userId: string) {
  if (!trackIds.length || !process.env.EPIDEMIC_SOUND_API_KEY) return;
  await fetch(new URL("/v0/usage", BASE_URL), {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey()}`, "content-type": "application/json", "x-partner-user-id": userId },
    body: JSON.stringify({ eventType: "EXPORTED", platform: "LOCAL", trackIds }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
}
