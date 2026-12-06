import { createHash, randomUUID } from 'node:crypto';
import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authorized, validOrigin } from '@/lib/server/access';
import { validClipPath, validJobId } from '@/lib/server/media-paths';
import { jobState, runJob, setState } from '@/lib/server/jobs';
import { readObject, usesBlob, writeObject } from '@/lib/server/storage';
import { jobTimedOut } from '@/lib/server/job-timeout';
import { resolveAnalysisModel } from '@/lib/pipeline/vision';

// Large 4K sources need longer than the 300s default (Pro extended duration).
export const maxDuration = 1800;
export const runtime = 'nodejs';
const schema = z.object({ clips: z.array(z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().trim().min(1).max(150),
  pathname: z.string().max(150).refine(validClipPath),
}).strict()).nonempty() }).strict();

export async function POST(req: NextRequest) {
  if (!authorized(req) || !validOrigin(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (process.env.VERCEL === '1' && !usesBlob()) return NextResponse.json({ error: 'Private Blob storage is not configured.' }, { status: 503 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Upload at least one valid clip first.' }, { status: 400 });
  const { clips } = parsed.data;
  if (new Set(clips.map(c => c.id)).size !== clips.length || new Set(clips.map(c => c.pathname)).size !== clips.length) {
    return NextResponse.json({ error: 'Use distinct video files.' }, { status: 400 });
  }
  // Reuse jobs only for the same analysis generation and resolved model.
  // A new model can re-edit retained uploads without re-uploading.
  const analysisModel = resolveAnalysisModel();
  const fingerprint = createHash('sha256')
    .update(JSON.stringify(['windowed-analysis-v1', analysisModel, ...clips.map(c => c.pathname)]))
    .digest('hex');
  let cachePath = `requests/${fingerprint}.txt`;
  let slotOpen = false;
  for (let attempt = 0; attempt < 24; attempt++) {
    const existing = await readObject(cachePath);
    if (!existing) { slotOpen = true; break; }
    const jobId = Buffer.from(existing).toString('utf8');
    const job = validJobId(jobId) ? await jobState(jobId) : null;
    if (!job) return NextResponse.json({ error: 'This reel is starting. Try again in a moment.' }, { status: 409 });
    if (job.status !== 'failed' && !jobTimedOut(job)) return NextResponse.json({ jobId }, { status: 202 });
    // A unique retry key preserves single-start behavior for concurrent retries.
    cachePath = `requests/${fingerprint}-${jobId}.txt`;
  }
  if (!slotOpen) return NextResponse.json({ error: 'Retry limit for this selection reached.' }, { status: 409 });
  const jobId = randomUUID();
  const createdAt = Date.now();
  try {
    // Publish a request pointer only once its job record exists, so a failed
    // job-state write cannot permanently block a retry for these uploads.
    await setState(jobId, { status: 'queued', progress: 0, createdAt, message: 'Preparing the edit…' }, false);
    await writeObject(cachePath, jobId, 'text/plain');
  } catch {
    const winner = await readObject(cachePath).catch(() => null);
    const winnerId = winner ? Buffer.from(winner).toString('utf8') : '';
    if (winnerId !== jobId && validJobId(winnerId))
      return NextResponse.json({ jobId: winnerId }, { status: 202 });
    if (winnerId !== jobId)
      return NextResponse.json({ error: 'Could not start the reel. Your uploaded clips are saved; try again.' }, { status: 503 });
    // A timed-out write may have succeeded. Owning the pointer permits start.
  }
  after(() => runJob(jobId, clips, createdAt));
  return NextResponse.json({ jobId }, { status: 202 });
}
