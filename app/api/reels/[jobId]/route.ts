import { NextRequest, NextResponse } from 'next/server';
import { authorized } from '@/lib/server/access';
import { jobState } from '@/lib/server/jobs';
import { validJobId } from '@/lib/server/media-paths';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  if (!authorized(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const { jobId } = await context.params;
  const job = validJobId(jobId) ? await jobState(jobId) : null;
  if (!job) return NextResponse.json({ error: 'Reel not found.' }, { status: 404 });
  if ((job.status === 'queued' || job.status === 'processing') && Date.now() - job.createdAt > 315000) {
    return NextResponse.json({ status: 'failed', progress: 100, message: 'Generation timed out. Try smaller or shorter files.' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json(job, { headers: { 'Cache-Control': 'no-store' } });
}
