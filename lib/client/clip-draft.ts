import { z } from "zod";
import { validJobId, videoExtension } from "../server/media-paths";

const key = "lookloop-draft-v1";
const clipShape = z.object({
  id: z.string().refine(validJobId),
  name: z
    .string()
    .min(1)
    .max(150)
    .refine(name => !!videoExtension(name)),
  size: z.number().int().positive(),
  lastModified: z.number().int().nonnegative(),
  uploaded: z.boolean(),
});
export type DraftClip = z.infer<typeof clipShape>;
const draftShape = z
  .object({
    clips: z.array(clipShape),
    jobId: z.string().refine(validJobId).nullable(),
  })
  .refine(({ clips }) => new Set(clips.map(({ id }) => id)).size === clips.length);
export type ClipDraft = z.infer<typeof draftShape>;

export function clipPath(clip: Pick<DraftClip, "id" | "name">) {
  return `clips/${clip.id}.${videoExtension(clip.name)}`;
}
export function sameFile(clip: DraftClip, file: Pick<File, "name" | "size" | "lastModified">) {
  return clip.name === file.name && clip.size === file.size && clip.lastModified === file.lastModified;
}
export function readDraft(storage: Pick<Storage, "getItem">): ClipDraft {
  try {
    const parsed = draftShape.safeParse(JSON.parse(storage.getItem(key) || "null"));
    if (parsed.success) return parsed.data;
  } catch {
    /* Browser storage unavailable or corrupt. */
  }
  return { clips: [], jobId: null };
}
export function saveDraft(storage: Pick<Storage, "setItem">, draft: ClipDraft) {
  try {
    storage.setItem(key, JSON.stringify(draftShape.parse(draft)));
    return true;
  } catch {
    return false;
  }
}
