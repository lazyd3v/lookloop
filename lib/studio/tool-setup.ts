import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { DirectSource } from "../pipeline/direct-download";
import type { SourceClip } from "../pipeline/plan";
import type { MediaMode } from "../pipeline/vm/media-vm";
import { presignedReadUrl, streamObject, usesBlob } from "../server/storage";
import { loadProject, type Project } from "./project";

export function mediaMode(): { mode: MediaMode; synthetic: boolean; direct?: DirectSource } {
  const local = process.env.VERCEL !== "1" && process.env.LOOKLOOP_LOCAL_FFMPEG === "1";
  return {
    mode: local ? "local" : "sandbox",
    synthetic: local && process.env.LOOKLOOP_SYNTHETIC === "1",
    // The sandbox downloads originals itself with per-file presigned URLs;
    // `loadSource` relays them through this function if that fails.
    ...(!local && usesBlob() && { direct: { presign: (clip, validForMs) => presignedReadUrl(clip.pathname, validForMs) } }),
  };
}

export async function loadSource(clip: SourceClip) {
  const data = await streamObject(clip.pathname);
  if (!data?.length) {
    await data?.stream.cancel();
    throw new Error(`“${clip.name}” is missing from storage. Ask the user to attach it again.`);
  }
  return Readable.fromWeb(data.stream as NodeReadableStream<Uint8Array>);
}

export async function requireProject(projectId: string): Promise<Project> {
  const project = await loadProject(projectId);
  if (!project) throw new Error("This project has no clips yet. Ask the user to attach video clips with the paperclip button.");
  return project;
}
