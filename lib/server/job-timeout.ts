export const JOB_STALE_AFTER_MS = 315_000;

export function jobTimedOut(job: { status: string; createdAt: number }, now = Date.now()) {
  return (job.status === 'queued' || job.status === 'processing') && now - job.createdAt > JOB_STALE_AFTER_MS;
}
