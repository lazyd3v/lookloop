import { get, head, put } from '@vercel/blob';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const usesBlob = () => !!process.env.BLOB_READ_WRITE_TOKEN;
const root = process.env.LOOKLOOP_LOCAL_DATA || join(process.cwd(), '.lookloop-data');
function localPath(path: string) {
  if (!/^[a-z0-9._/-]+$/i.test(path) || path.split('/').some(p => !p || p === '.' || p === '..')) throw new Error('Invalid storage path.');
  return join(/*turbopackIgnore: true*/ root, path);
}
function localOnly() {
  if (process.env.VERCEL === '1') throw new Error('Private Blob storage is not configured.');
}
export async function writeObject(path: string, data: string | Uint8Array, contentType: string, overwrite = false) {
  if (usesBlob()) {
    return await put(path, typeof data === 'string' ? data : Buffer.from(data), { access: 'private', addRandomSuffix: false, allowOverwrite: overwrite, contentType, cacheControlMaxAge: 0 });
  }
  localOnly();
  const file = localPath(path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, data, { flag: overwrite ? 'w' : 'wx' });
}
export async function readObject(path: string) {
  if (usesBlob()) {
    const result = await get(path, { access: 'private', useCache: false });
    if (!result || result.statusCode !== 200) return null;
    return new Uint8Array(await new Response(result.stream).arrayBuffer());
  }
  localOnly();
  try { return new Uint8Array(await readFile(/*turbopackIgnore: true*/ localPath(path))); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; }
}
export async function objectSize(path: string) {
  if (usesBlob()) return (await head(path)).size;
  localOnly();
  return (await stat(/*turbopackIgnore: true*/ localPath(path))).size;
}
