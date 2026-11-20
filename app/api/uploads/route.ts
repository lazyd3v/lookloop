import { handleUpload } from '@vercel/blob/client';
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { authorized, validOrigin } from '@/lib/server/access';
import { MAX_CLIP_BYTES, VIDEO_TYPES, validClipPath, validJobId, videoExtension } from '@/lib/server/media-paths';
import { storedObjectSize, usesBlob, writeLocalUpload } from '@/lib/server/storage';

export async function GET(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const direct = usesBlob();
  const pathname = req.nextUrl.searchParams.get('pathname');
  const options = { headers: { 'Cache-Control': 'private, no-store' } };
  if (pathname === null) return NextResponse.json({ direct }, options);
  const size = Number(req.nextUrl.searchParams.get('size'));
  if (!validClipPath(pathname) || !Number.isSafeInteger(size) || size < 1 || size > MAX_CLIP_BYTES) {
    return NextResponse.json({ error: 'Invalid clip handle or size.' }, { status: 400 });
  }
  try {
    const actual = await storedObjectSize(pathname);
    if (actual !== null && actual !== size) {
      return NextResponse.json({ error: 'The saved clip does not match this file. Remove it and add it again.' }, { status: 409 });
    }
    return NextResponse.json({ direct, uploaded: actual === size }, options);
  } catch {
    return NextResponse.json({ error: 'Could not check saved clips. Try again.' }, { status: 503 });
  }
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
  const id = req.nextUrl.searchParams.get('id');
  if (!ext || (id !== null && !validJobId(id)) || !req.body) {
    return NextResponse.json({ error: 'Upload an MP4 or MOV with a valid clip ID.' }, { status: 400 });
  }
  if (Number(req.headers.get('content-length')) > MAX_CLIP_BYTES) {
    return NextResponse.json({ error: 'Upload exceeds 1 GB.' }, { status: 413 });
  }
  const pathname = `clips/${id ?? randomUUID()}.${ext}`;
  const written = await writeLocalUpload(pathname, req.body, MAX_CLIP_BYTES);
  if (written === 'empty') return NextResponse.json({ error: 'Empty clip.' }, { status: 400 });
  if (written === 'too-large') return NextResponse.json({ error: 'Upload exceeds 1 GB.' }, { status: 413 });
  return NextResponse.json({ pathname });
}
