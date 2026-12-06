// Slightly longer than the reel route's 1800s maxDuration.
export const JOB_STALE_AFTER_MS = 1_830_000;

export function jobTimedOut(job: { status: string; createdAt: number }, now = Date.now()) {
  return (job.status === 'queued' || job.status === 'processing') && now - job.createdAt > JOB_STALE_AFTER_MS;
}
