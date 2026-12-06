import { NextRequest } from 'next/server';
import { authorized } from '@/lib/server/access';
import { reelPath, validJobId } from '@/lib/server/media-paths';
import { videoResponse } from '@/lib/server/video-response';

export async function GET(req: NextRequest, context: {params: Promise<{jobId: string}>}) {
  if (!authorized(req)) return new Response(null, { status: 401 });
  const { jobId } = await context.params;
  if (!validJobId(jobId)) return new Response(null, { status: 404 });
  return videoResponse(req, reelPath(jobId), {
    contentType: 'video/mp4', filename: 'lookloop-reel.mp4',
    download: req.nextUrl.searchParams.get('download') === '1',
  });
}
