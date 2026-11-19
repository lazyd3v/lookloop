import { NextRequest, NextResponse } from 'next/server';
import { authorized } from '@/lib/server/access';
import { jobState } from '@/lib/server/jobs';
import { validJobId } from '@/lib/server/media-paths';
import { jobTimedOut } from '@/lib/server/job-timeout';

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  if (!authorized(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  const { jobId } = await context.params;
  const job = validJobId(jobId) ? await jobState(jobId) : null;
  if (!job) return NextResponse.json({ error: 'Reel not found.' }, { status: 404 });
  if (jobTimedOut(job)) {
    return NextResponse.json({ status: 'failed', progress: 100, message: 'The render timed out on the server. Try Generate Reel again to reuse your uploaded clips.' }, { headers: { 'Cache-Control': 'no-store' } });
  }
  return NextResponse.json(job, { headers: { 'Cache-Control': 'no-store' } });
}
