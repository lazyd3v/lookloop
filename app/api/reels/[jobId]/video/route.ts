import { NextRequest } from 'next/server';
import { authorized } from '@/lib/server/access';
import { reelPath } from '@/lib/server/jobs';
import { validJobId } from '@/lib/server/media-paths';
import { readObject } from '@/lib/server/storage';

export async function GET(req: NextRequest, context: {params: Promise<{jobId: string}>}) {
  if (!authorized(req)) return new Response(null, { status: 401 });
  const { jobId } = await context.params;
  if (!validJobId(jobId)) return new Response(null, { status: 404 });
  const data = await readObject(reelPath(jobId));
  if (!data?.length) return new Response(null, { status: 404 });
  const download = req.nextUrl.searchParams.get('download') === '1';
  const headers = new Headers({
    'Content-Type': 'video/mp4',
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="lookloop-reel.mp4"',
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
  });
  const range = req.headers.get('range');
  if (range && !download) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    const n = data.length;
    const start = m?.[1] ? Number(m[1]) : Math.max(0, n - Number(m?.[2] || 0));
    const end = m?.[1] && m[2] ? Math.min(n - 1, Number(m[2])) : n - 1;
    if (!m || !Number.isSafeInteger(start) || start >= n || end < start) {
      headers.set('Content-Range', `bytes */${n}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('Content-Range', `bytes ${start}-${end}/${n}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(new Uint8Array(data.subarray(start, end + 1)), { status: 206, headers });
  }
  headers.set('Content-Length', String(data.length));
  return new Response(new Uint8Array(data), { headers });
}
