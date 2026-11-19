import { handleUpload } from '@vercel/blob/client';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authorized, validOrigin } from '@/lib/server/access';
import { MAX_CLIP_BYTES, VIDEO_TYPES, validClipPath, videoExtension } from '@/lib/server/media-paths';
import { usesBlob, writeObject } from '@/lib/server/storage';

export function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  return NextResponse.json({ direct: usesBlob() }, { headers: { 'Cache-Control': 'no-store' } });
}
export async function POST(req: NextRequest) {
  if (usesBlob()) {
    try {
      const body = await req.json();
      return NextResponse.json(await handleUpload({
        body,
        request: req,
        onBeforeGenerateToken: async (pathname) => {
          if (!authorized(req) || !validOrigin(req) || !validClipPath(pathname)) throw new Error('Upload not permitted.');
          return { allowedContentTypes: VIDEO_TYPES, maximumSizeInBytes: MAX_CLIP_BYTES, addRandomSuffix: false, allowOverwrite: false };
        },
        onUploadCompleted: async () => {}
      }));
    } catch { return NextResponse.json({ error: 'Upload not permitted.' }, { status: 400 }); }
  }
  if (!authorized(req) || !validOrigin(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (process.env.VERCEL === '1') return NextResponse.json({ error: 'Private Blob storage is not configured.' }, { status: 503 });
  const ext = videoExtension(req.nextUrl.searchParams.get('name') || '');
  if (!ext || Number(req.headers.get('content-length')) > MAX_CLIP_BYTES || !req.body) {
    return NextResponse.json({ error: 'Upload MP4, MOV or WebM, up to 100 MB.' }, { status: 400 });
  }
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_CLIP_BYTES) {
      await reader.cancel();
      return NextResponse.json({ error: 'Upload exceeds 100 MB.' }, { status: 413 });
    }
    chunks.push(Buffer.from(value));
  }
  if (!total) return NextResponse.json({ error: 'Empty clip.' }, { status: 400 });
  const pathname = `clips/${randomUUID()}.${ext}`;
  await writeObject(pathname, Buffer.concat(chunks), 'application/octet-stream');
  return NextResponse.json({ pathname });
}
