import { z } from "zod";
import { MAX_CLIP_BYTES, MAX_TOTAL_CLIP_BYTES, validJobId, videoExtension } from "../server/media-paths";

const key = "lookloop-draft-v1";
const clipShape = z.object({
  id: z.string().refine(validJobId),
  name: z.string().min(1).max(150).refine(name => !!videoExtension(name)),
  size: z.number().int().positive().max(MAX_CLIP_BYTES),
  lastModified: z.number().int().nonnegative(),
  uploaded: z.boolean(),
});
export type DraftClip = z.infer<typeof clipShape>;
const draftShape = z.object({
  clips: z.array(clipShape).max(6),
  jobId: z.string().refine(validJobId).nullable(),
}).refine(({clips}) => new Set(clips.map(({id}) => id)).size === clips.length &&
  clips.reduce((sum, {size}) => sum + size, 0) <= MAX_TOTAL_CLIP_BYTES);
export type ClipDraft = z.infer<typeof draftShape>;

export function clipPath(clip: Pick<DraftClip, "id" | "name">) {
  return `clips/${clip.id}.${videoExtension(clip.name)}`;
}
export function sameFile(clip: DraftClip, file: Pick<File,"name"|"size"|"lastModified">) {
  return clip.name === file.name && clip.size === file.size && clip.lastModified === file.lastModified;
}
export function readDraft(storage: Pick<Storage, "getItem">): ClipDraft {
  try {
    const parsed = draftShape.safeParse(JSON.parse(storage.getItem(key) || "null"));
    if (parsed.success) return parsed.data;
  } catch { /* Browser storage unavailable or corrupt. */ }
  return { clips: [], jobId: null };
}
export function saveDraft(storage: Pick<Storage, "setItem">, draft: ClipDraft) {
  try {
    storage.setItem(key, JSON.stringify(draftShape.parse(draft)));
    return true;
  } catch { return false; }
}

const fileStore = "pending";
function openFiles(): Promise<IDBDatabase> {
  return new Promise((resolve,reject) => {
    const req = indexedDB.open("lookloop-pending-clips", 1);
    req.onupgradeneeded = () => req.result.createObjectStore(fileStore);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Pending file storage is blocked."));
  });
}
async function fileOp<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openFiles();
  try {
    return await new Promise((resolve,reject) => {
      const tx = db.transaction(fileStore,mode);
      const req = action(tx.objectStore(fileStore));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = tx.onerror = () => reject(tx.error ?? req.error);
    });
  } finally { db.close(); }
}
export const pendingFile = (id:string) => fileOp<unknown>("readonly", store => store.get(id));
export const savePendingFile = (id:string,file:File) => fileOp("readwrite", store => store.put(file,id));
export const removePendingFile = (id:string) => fileOp("readwrite", store => store.delete(id));
