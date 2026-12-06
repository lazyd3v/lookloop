import { Buffer } from "node:buffer";
import { z } from "zod";
import type { ClipAnalysis } from "../pipeline/vision";
import { MAX_CLIPS_PER_MESSAGE, projectPath, validClipPath, validJobId, videoExtension } from "../server/media-paths";
import { readObject, storedObjectSize, writeObject } from "../server/storage";

/**
 * A studio project is one chat conversation plus everything the agent made in it:
 * attached source clips, their analysis, and every render. The browser only ever
 * sees the public view (no storage paths beyond the clip handle it uploaded).
 */
const uuid = z.string().refine(validJobId);

export const attachedClipSchema = z
  .object({
    id: uuid,
    name: z
      .string()
      .trim()
      .min(1)
      .max(150)
      .refine(name => !!videoExtension(name)),
    size: z.number().int().positive(),
    pathname: z.string().max(150).refine(validClipPath),
  })
  .strict();
export type AttachedClip = z.infer<typeof attachedClipSchema>;

const segmentSchema = z.object({
  clipId: z.string(),
  startSec: z.number(),
  endSec: z.number(),
  overlay: z.string(),
  reason: z.string(),
});

const trackSchema = z.object({
  trackId: uuid,
  title: z.string(),
  artist: z.string(),
  bpm: z.number().optional(),
  lengthSec: z.number().optional(),
  moods: z.array(z.string()).default([]),
  genres: z.array(z.string()).default([]),
  hasVocals: z.boolean().optional(),
  explicit: z.boolean().optional(),
  coverUrl: z.string().url().optional(),
});

/** A track the editor offered the creator, with its one-line reason. */
const candidateSchema = trackSchema.extend({ why: z.string(), offeredAt: z.number() });
export type MusicCandidate = z.infer<typeof candidateSchema>;

/** The track the creator picked. Its MP3 is stored once at `musicPath(trackId)`. */
const soundtrackSchema = trackSchema.extend({ chosenAt: z.number() });
export type Soundtrack = z.infer<typeof soundtrackSchema>;

export const renderSchema = z.object({
  id: uuid,
  title: z.string(),
  summary: z.string(),
  caption: z.string(),
  decisions: z.array(z.string()),
  segments: z.array(segmentSchema),
  durationSec: z.number(),
  createdAt: z.number(),
  music: z.object({ trackId: uuid, title: z.string(), artist: z.string(), startSec: z.number() }).optional(),
});
export type ProjectRender = z.infer<typeof renderSchema>;

const projectSchema = z.object({
  id: uuid,
  createdAt: z.number(),
  updatedAt: z.number(),
  clips: z.array(attachedClipSchema.extend({ addedAt: z.number() })),
  // Written only by the analysis tool from validated model output.
  analysis: z.record(
    z.string(),
    z.custom<ClipAnalysis & { name: string; model: string }>(value => typeof value === "object" && value !== null),
  ),
  renders: z.array(renderSchema).max(100),
  // Every track offered so far, keyed by track id, so old pickers in the chat still show their tracks.
  musicCandidates: z.record(z.string(), candidateSchema).default({}),
  // undefined: not decided yet; null: the creator chose no music.
  soundtrack: soundtrackSchema.nullable().optional(),
});
export type Project = z.infer<typeof projectSchema>;

export function emptyProject(id: string): Project {
  const now = Date.now();
  return { id, createdAt: now, updatedAt: now, clips: [], analysis: {}, renders: [], musicCandidates: {} };
}

export async function loadProject(id: string): Promise<Project | null> {
  if (!validJobId(id)) return null;
  const data = await readObject(projectPath(id));
  if (!data) return null;
  return projectSchema.parse(JSON.parse(Buffer.from(data).toString("utf8")));
}

export async function saveProject(project: Project) {
  project.updatedAt = Date.now();
  await writeObject(projectPath(project.id), JSON.stringify(project), "application/json", true);
}

/**
 * Adds uploaded clips to the project after checking each one really exists in
 * storage with the size the browser claims. Returns a note for the model about
 * anything that could not be attached.
 */
export async function attachClips(project: Project, incoming: unknown): Promise<{ added: AttachedClip[]; problems: string[] }> {
  const parsed = z.array(z.unknown()).max(MAX_CLIPS_PER_MESSAGE).safeParse(incoming);
  if (!parsed.success) return { added: [], problems: [`At most ${MAX_CLIPS_PER_MESSAGE} clips can be attached in one message.`] };
  const added: AttachedClip[] = [];
  const problems: string[] = [];
  for (const value of parsed.data) {
    const clip = attachedClipSchema.safeParse(value);
    if (!clip.success || clip.data.pathname !== `clips/${clip.data.id}.${videoExtension(clip.data.name)}`) {
      problems.push("One attachment was not a valid uploaded MP4 or MOV clip.");
      continue;
    }
    if (project.clips.some(existing => existing.id === clip.data.id)) continue;
    const stored = await storedObjectSize(clip.data.pathname).catch(() => null);
    if (stored !== clip.data.size) {
      problems.push(`“${clip.data.name}” has not finished uploading.`);
      continue;
    }
    project.clips.push({ ...clip.data, addedAt: Date.now() });
    added.push(clip.data);
  }
  return { added, problems };
}

/** What the browser needs to draw the preview panel. */
export function publicProject(project: Project) {
  return {
    id: project.id,
    clips: project.clips.map(({ id, name, size, pathname }) => {
      const analysis = project.analysis[id];
      return {
        id,
        name,
        size,
        url: `/api/clips/video?pathname=${encodeURIComponent(pathname)}`,
        durationSec: analysis?.durationSec,
        analyzed: Boolean(analysis),
        description: analysis?.description,
      };
    }),
    renders: project.renders.map(render => ({
      ...render,
      videoUrl: `/api/reels/${render.id}/video`,
      downloadUrl: `/api/reels/${render.id}/video?download=1&project=${project.id}`,
    })),
    musicCandidates: project.musicCandidates,
    soundtrack: project.soundtrack ?? null,
  };
}
export type PublicProject = ReturnType<typeof publicProject>;
