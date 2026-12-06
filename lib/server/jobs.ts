import { Buffer } from 'node:buffer';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { MediaSetupError, UnreadableClipError, produceReel } from '@/lib/pipeline/media';
import { analyzeVisuals } from '@/lib/pipeline/vision';
import { validatePlan, type SourceClip } from '@/lib/pipeline/plan';
import { InsufficientUsableFootageError, planEdit } from '@/lib/agent/editor';
import { readObject, streamObject, writeObject } from './storage';

export type JobState = {
  status: 'queued' | 'processing' | 'completed' | 'failed';
  progress: number;
  message: string;
  createdAt: number;
  result?: Record<string, unknown>;
};

const jobPath = (id: string) => `jobs/${id}.json`;
export const reelPath = (id: string) => `reels/${id}.mp4`;
export async function jobState(id: string): Promise<JobState | null> {
  const data = await readObject(jobPath(id));
  return data ? JSON.parse(Buffer.from(data).toString('utf8')) as JobState : null;
}

export async function setState(id: string, data: JobState, overwrite = true) {
  await writeObject(jobPath(id), JSON.stringify(data), 'application/json', overwrite);
}

async function load(clip: SourceClip) {
  const data = await streamObject(clip.pathname);
  if (!data || !data.length) {
    await data?.stream.cancel();
    throw new Error('Clip is missing or empty.');
  }
  return Readable.fromWeb(data.stream as NodeReadableStream<Uint8Array>);
}

export async function runJob(id: string, clips: SourceClip[], createdAt: number) {
  const mark = (status: JobState['status'], progress: number, message: string, result?: JobState['result']) => {
    console.log('LookLoop job stage', id, status, progress, `${((Date.now() - createdAt) / 1000).toFixed(1)}s`);
    return setState(id, { status, progress, message, result, createdAt });
  };
  let stage = 'media';
  try {
    await mark('processing', 10, 'Preparing video and audio for analysis…');
    const local = process.env.VERCEL !== '1' && process.env.LOOKLOOP_LOCAL_FFMPEG === '1';
    const synthetic = local && process.env.LOOKLOOP_SYNTHETIC === '1';
    const mode = local ? 'local' : 'sandbox';
    let layout: Awaited<ReturnType<typeof planEdit>>['layout'] | undefined;
    const { plan, video: bytes } = await produceReel(clips, load, async (prepared) => {
      const metadata = prepared.map(({ analysisParts: _analysisParts, ...clip }) => clip);
      await mark('processing', 35, 'Analyzing the footage…');
      stage = 'analysis';
      let planned;
      if (synthetic) {
        const segments = [];
        let remaining = 18;
        for (const clip of metadata) {
          if (remaining <= 0) break;
          const endSec = Math.min(clip.durationSec, remaining);
          segments.push({ clipId: clip.id, startSec: 0, endSec, overlay: '', reason: 'Synthetic test clip.' });
          remaining -= endSec;
        }
        planned = validatePlan({ title: 'Synthetic reel', summary: 'Local pipeline test without inference.', decisions: ['Joined synthetic clips.'], segments, caption: 'Synthetic footage.' }, metadata);
      } else {
        const visual = await analyzeVisuals(prepared);
        await mark('processing', 58, 'Eve is planning the edit…');
        stage = 'plan';
        const output = await planEdit({ clips: metadata, visuals: visual }, { operationId: id });
        planned = output.plan;
        layout = output.layout;
      }
      await mark('processing', 76, 'Rendering your vertical MP4…');
      stage = 'render';
      return planned;
    }, mode);
    await writeObject(reelPath(id), bytes, 'video/mp4');
    const video = `/api/reels/${id}/video`;
    const result = {
      title: plan.title, caption: plan.caption, summary: plan.summary, decisions: plan.decisions,
      clips: plan.segments.map((s) => ({ name: clips.find(c => c.id === s.clipId)?.name ?? 'Video clip', inSeconds: s.startSec, outSeconds: s.endSec, reason: s.reason })),
      videoUrl: video, downloadUrl: video + '?download=1',
      layout,
    };
    const { buildReelSpec } = await import('@/lib/reel-catalog');
    await mark('completed', 100, 'Your reel is ready.', { ...result, uiSpec: buildReelSpec(result, layout) });
  } catch (error) {
    if (error instanceof MediaSetupError) stage = 'setup';
    console.error('LookLoop job failed', id, stage, error instanceof Error ? `${error.name}: ${error.message}${error.cause instanceof Error ? ` (cause: ${error.cause.message})` : ''}`.replace(/https?:\/\/\S+/gi, '[url]').replace(/“[^”]+”/g, '[clip]').slice(0, 400) : 'Error');
    const errors: Record<string, string> = {
      setup: 'The video processor could not start. Try Generate Reel again to reuse your uploaded clips.',
      media: 'Could not load the source clips. Check that the uploads finished and try again.',
      analysis: 'The video analysis service could not finish. Try again later.',
      plan: 'Eve could not create a valid edit from these clips. Try a different set.',
      render: 'The reel could not be rendered. Try shorter or smaller clips.',
    };
    await mark('failed', 100, error instanceof InsufficientUsableFootageError || error instanceof UnreadableClipError
      ? error.message : errors[stage] ?? 'Generation failed.');
  }
}
