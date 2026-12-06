"use client";

import { upload } from "@vercel/blob/client";
import { z } from "zod";
import { formatVideoSize, videoExtension } from "@/lib/server/media-paths";
import { clipPath } from "@/lib/client/clip-draft";

export type ClipRef = { id: string; name: string; size: number; pathname: string };
const mediaTypes: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime" };

export async function readJson(response: Response) {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? data.error : `The request failed (${response.status}). Try again.`);
  }
  return data;
}

/** Returns a reason the file can't be used, or null. */
export function rejectFile(file: File): string | null {
  if (!videoExtension(file.name)) return `“${file.name}” isn’t an MP4 or MOV.`;
  if (!file.size) return `“${file.name}” is empty.`;
  if (file.name.length > 150) return "Use a shorter file name.";
  return null;
}

let directUploads: Promise<boolean> | null = null;
function usesDirectUpload() {
  directUploads ??= fetch("/api/uploads", { cache: "no-store" })
    .then(readJson)
    .then(data => z.object({ direct: z.boolean() }).parse(data).direct)
    .catch(error => {
      directUploads = null;
      throw error;
    });
  return directUploads;
}

/** Uploads one clip into private storage and returns the handle the agent can use. */
export async function uploadClip(file: File, onProgress: (percent: number | null) => void, signal?: AbortSignal): Promise<ClipRef> {
  const id = crypto.randomUUID();
  const pathname = clipPath({ id, name: file.name });
  const extension = videoExtension(file.name);
  const contentType = extension && mediaTypes[extension];
  if (!contentType) throw new Error(`“${file.name}” isn’t an MP4 or MOV.`);
  if (await usesDirectUpload()) {
    const blob = await upload(pathname, file, {
      access: "private",
      contentType,
      handleUploadUrl: "/api/uploads",
      multipart: file.size > 5_000_000,
      abortSignal: signal,
      onUploadProgress: ({ percentage }) => onProgress(percentage),
    });
    if (blob.pathname !== pathname) throw new Error("Unexpected clip location.");
  } else {
    onProgress(null);
    const body = await readJson(
      await fetch(`/api/uploads?${new URLSearchParams({ name: file.name, id })}`, {
        method: "POST",
        headers: { "content-type": contentType },
        body: file,
        signal,
      }),
    );
    if (body?.pathname !== pathname) throw new Error("Unexpected clip location.");
  }
  onProgress(100);
  return { id, name: file.name, size: file.size, pathname };
}

export const formatBytes = formatVideoSize;
export const formatSeconds = (value: number) => {
  const whole = Math.floor(value);
  return `${Math.floor(whole / 60)}:${(whole % 60).toString().padStart(2, "0")}.${Math.floor(value * 10 + 1e-8) % 10}`;
};
