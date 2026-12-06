import { BlobNotFoundError, get, head, issueSignedToken, presignUrl, put } from "@vercel/blob";
import { link, mkdir, open, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export const usesBlob = () => !!process.env.BLOB_READ_WRITE_TOKEN;
const root = process.env.LOOKLOOP_LOCAL_DATA || join(process.cwd(), ".lookloop-data");
function localPath(path: string) {
  if (!/^[a-z0-9._/-]+$/i.test(path) || path.split("/").some(p => !p || p === "." || p === "..")) throw new Error("Invalid storage path.");
  return join(/*turbopackIgnore: true*/ root, path);
}
function localOnly() {
  if (process.env.VERCEL === "1") throw new Error("Private Blob storage is not configured.");
}
export async function writeObject(path: string, data: string | Uint8Array, contentType: string, overwrite = false) {
  if (usesBlob()) {
    return await put(path, typeof data === "string" ? data : Buffer.from(data), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: overwrite,
      contentType,
      cacheControlMaxAge: 0,
    });
  }
  localOnly();
  const file = localPath(path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data, { flag: overwrite ? "w" : "wx" });
}
export async function readObject(path: string) {
  if (usesBlob()) {
    const result = await get(path, { access: "private", useCache: false });
    if (!result || result.statusCode !== 200) return null;
    return new Uint8Array(await new Response(result.stream).arrayBuffer());
  }
  localOnly();
  try {
    return new Uint8Array(await readFile(/*turbopackIgnore: true*/ localPath(path)));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}
export async function objectSize(path: string) {
  if (usesBlob()) return (await head(path)).size;
  localOnly();
  return (await stat(/*turbopackIgnore: true*/ localPath(path))).size;
}

export async function streamObject(path: string, range?: string) {
  if (usesBlob()) {
    const result = await get(path, { access: "private", ...(range ? { headers: { Range: range } } : {}) });
    if (!result || result.statusCode !== 200) return null;
    return { stream: result.stream, length: result.blob.size, contentRange: result.headers.get("content-range") };
  }
  localOnly();
  try {
    const file = await import("node:fs/promises").then(fs => fs.open(/*turbopackIgnore: true*/ localPath(path), "r"));
    try {
      const { size } = await file.stat();
      return { stream: file.readableWebStream({ autoClose: true }) as ReadableStream<Uint8Array>, length: size, contentRange: null };
    } catch (err) {
      await file.close();
      throw err;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * A read-only URL for one private blob that expires after `validForMs`. The
 * delegation behind it is scoped to this pathname and to `get` only, so it
 * can't read other blobs or write. Treat the URL as a secret: never log it.
 */
export async function presignedReadUrl(path: string, validForMs: number): Promise<string> {
  if (!usesBlob()) throw new Error("Presigned URLs need Blob storage.");
  const validUntil = Date.now() + validForMs;
  const token = await issueSignedToken({ pathname: path, operations: ["get"], validUntil });
  const { presignedUrl } = await presignUrl(token, { operation: "get", pathname: path, validUntil, access: "private" });
  return presignedUrl;
}

export async function storedObjectSize(path: string): Promise<number | null> {
  try {
    return await objectSize(path);
  } catch (error) {
    if (error instanceof BlobNotFoundError || (error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

// The temporary filename is not a valid clip handle; commit only a complete file.
export async function writeLocalUpload(path: string, body: ReadableStream<Uint8Array>) {
  localOnly();
  const file = localPath(path);
  const temp = file + "." + randomUUID() + ".partial";
  await mkdir(dirname(temp), { recursive: true });
  const handle = await open(/*turbopackIgnore: true*/ temp, "wx");
  const reader = body.getReader();
  let total = 0;
  try {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        await handle.writeFile(value);
      }
    } finally {
      try {
        await handle.close();
      } finally {
        reader.releaseLock();
      }
    }
    if (total === 0) return "empty";
    try {
      await link(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (await storedObjectSize(path)) !== total) throw error;
    }
    return "uploaded";
  } finally {
    await unlink(temp).catch(() => {});
  }
}
