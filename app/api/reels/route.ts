import { createHash, randomUUID } from 'node:crypto';
import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authorized, validOrigin } from '@/lib/server/access';
import { validClipPath } from '@/lib/server/media-paths';
import { jobState, runJob, setState } from '@/lib/server/jobs';
import { readObject, usesBlob, writeObject } from '@/lib/server/storage';
import { jobTimedOut } from '@/lib/server/job-timeout';

export const maxDuration = 300;
export const runtime = 'nodejs';
const schema = z.object({ clips: z.array(z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  name: z.string().trim().min(1).max(150),
  pathname: z.string().max(150).refine(validClipPath),
}).strict()).min(3).max(6) }).strict();

export async function POST(req: NextRequest) {
  if (!authorized(req) || !validOrigin(req)) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 });
  if (process.env.VERCEL === '1' && !usesBlob()) return NextResponse.json({ error: 'Private Blob storage is not configured.' }, { status: 503 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Upload 3–6 valid clips first.' }, { status: 400 });
  const { clips } = parsed.data;
  if (new Set(clips.map(c => c.id)).size !== clips.length || new Set(clips.map(c => c.pathname)).size !== clips.length) {
    return NextResponse.json({ error: 'Use distinct video files.' }, { status: 400 });
  }
  const fingerprint = createHash('sha256').update(JSON.stringify(clips.map(c => c.pathname))).digest('hex');
  let cachePath = `requests/${fingerprint}.txt`;
  for (;;) {
    const existing = await readObject(cachePath);
    if (!existing) break;
    const jobId = Buffer.from(existing).toString('utf8');
    const job = await jobState(jobId);
    if (!job) return NextResponse.json({ error: 'This reel is starting. Try again in a moment.' }, { status: 409 });
    if (job.status !== 'failed' && !jobTimedOut(job)) return NextResponse.json({ jobId }, { status: 202 });
    // A unique retry key preserves single-start behavior for concurrent retries.
    cachePath = `requests/${fingerprint}-${jobId}.txt`;
  }
  const jobId = randomUUID();
  const createdAt = Date.now();
  try { await writeObject(cachePath, jobId, 'text/plain'); }
  catch { return NextResponse.json({ error: 'This reel is already starting, or storage is unavailable.' }, { status: 409 }); }
  await setState(jobId, { status: 'queued', progress: 0, createdAt, message: 'Preparing the edit…' }, false);
  after(() => runJob(jobId, clips, createdAt));
  return NextResponse.json({ jobId }, { status: 202 });
}
