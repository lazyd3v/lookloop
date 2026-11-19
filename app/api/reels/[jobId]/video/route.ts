import { NextRequest } from 'next/server';
import { authorized } from '@/lib/server/access';
import { reelPath } from '@/lib/server/jobs';
import { validJobId } from '@/lib/server/media-paths';
import { objectSize, streamObject } from '@/lib/server/storage';

function sliceStream(stream: ReadableStream<Uint8Array>, skip: number, remaining: number) {
  const reader = stream.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (remaining > 0) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        if (skip >= value.length) { skip -= value.length; continue; }
        const chunk = value.subarray(skip, skip + remaining);
        skip = 0;
        remaining -= chunk.length;
        controller.enqueue(chunk);
        if (remaining <= 0) { controller.close(); await reader.cancel(); }
        return;
      }
      controller.close(); await reader.cancel();
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

export async function GET(req: NextRequest, context: {params: Promise<{jobId: string}>}) {
  if (!authorized(req)) return new Response(null, { status: 401 });
  const { jobId } = await context.params;
  if (!validJobId(jobId)) return new Response(null, { status: 404 });
  const path = reelPath(jobId);
  const download = req.nextUrl.searchParams.get('download') === '1';
  const headers = new Headers({
    'Content-Type': 'video/mp4',
    'Content-Disposition': (download ? 'attachment' : 'inline') + '; filename="lookloop-reel.mp4"',
    'Cache-Control': 'private, no-store',
    'Accept-Ranges': 'bytes',
  });
  const range = req.headers.get('range');
  if (range && !download) {
    const n = await objectSize(path).catch(() => 0);
    if (!n) return new Response(null, { status: 404 });
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = m?.[1] ? Number(m[1]) : Math.max(0, n - Number(m?.[2] || 0));
    const end = m?.[1] && m[2] ? Math.min(n - 1, Number(m[2])) : n - 1;
    if (!m || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= n || end < start) {
      headers.set('Content-Range', `bytes */${n}`);
      return new Response(null, { status: 416, headers });
    }
    const object = await streamObject(path, `bytes=${start}-${end}`);
    if (!object) return new Response(null, { status: 404 });
    const contentRange = `bytes ${start}-${end}/${n}`;
    if (object.contentRange && object.contentRange !== contentRange) {
      await object.stream.cancel();
      return new Response(null, { status: 502 });
    }
    headers.set('Content-Range', contentRange);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(object.contentRange ? object.stream : sliceStream(object.stream, start, end - start + 1), { status: 206, headers });
  }
  const object = await streamObject(path);
  if (!object?.length) return new Response(null, { status: 404 });
  return new Response(object.stream, { headers });
}
