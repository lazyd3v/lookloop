import { after } from 'next/server';
import { bot } from '@/lib/studio/bot';

// Analysis and rendering run inside the streamed turn.
// Analysis and renders run inside the streamed turn; long 4K footage needs the full window.
export const maxDuration = 1800;
export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  return bot.webhooks.web(request, { waitUntil: (task) => after(() => task) });
}
