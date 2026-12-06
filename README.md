# LookLoop

A private studio for editing vertical videos by chatting with an AI editor. Sign in, attach MP4 or MOV clips, and describe the edit. The editor watches the footage, explains what it sees, renders a 9:16 MP4, and plays it in the preview panel. Ask for changes and it renders a new version. LookLoop does not impose a file-size, footage-duration, resolution, clip-count, or reel-length limit. Uploaded footage still needs to be decodable, and storage, compute, and request limits of the hosting and model providers still apply.

## How it works

- **Layout.** The preview panel is on the left: a player, the selected render's shot list, and a bin of renders and source clips. The chat is on the right. Each project is one conversation, and the browser remembers the current project.
- **Chat transport: [Chat SDK](https://chat-sdk.dev) Web adapter.** `lib/studio/bot.ts` creates a `Chat` bot with `@chat-adapter/web` at `POST /api/chat`. The browser uses `useChat` from `@chat-adapter/web/react`. Conversation history lives in the Chat SDK state adapter: Redis when `REDIS_URL` is set, otherwise memory. Memory is fine locally but is lost between instances in production.
- **Agent: AI SDK `ToolLoopAgent`** (`lib/studio/agent.ts`) on `openai/gpt-6-luna` (GPT-6 Luna) through AI Gateway, by default, with high reasoning effort and detailed reasoning summaries. Override it with `LOOKLOOP_CHAT_MODEL`; `anthropic/*` models get summarized thinking instead. It has two tools (`lib/studio/tools.ts`):
  - `analyze_footage` loads the clips into an FFmpeg sandbox, makes small proxies, and has Gemini log shot types, moments, usable and avoid windows, and audio.
  - `render_edit` validates a cut plan against that analysis and renders a 720×1280 H.264 MP4.
  Both tools stream progress steps.
- **What the chat shows.** `lib/studio/stream.ts` turns the agent stream into Chat SDK chunks: summarized model reasoning appears as a collapsible "Thinking" block, and each tool call appears as a live task row ("Rendering the edit · Cutting shot 3 of 5"). Then the reply text streams.
- **Storage.** Uploads go straight to **private Vercel Blob** (`/api/uploads`). The user's message carries clip handles in a `data-clips` part, and the server checks each handle against storage before attaching it. Project state (clips, analysis, renders) is stored at `projects/<id>.json`. Renders are stored at `reels/<id>.mp4` and stream with range support.
- **Run time.** Analysis and rendering run inside the streamed chat turn, so `/api/chat` has `maxDuration = 1800`. Very long footage can still hit the function or sandbox timeout.

## Local development

Use Node.js 24 and `npm ci`. To test without Gemini analysis or a sandbox, use local FFmpeg and synthetic analysis. The chat model still runs through AI Gateway.

```sh
vercel env pull   # AI Gateway credentials (VERCEL_OIDC_TOKEN) for the chat model
LOOKLOOP_LOCAL_FFMPEG=1 LOOKLOOP_SYNTHETIC=1 npm run dev
npm run typecheck
npm run test:media
npm run test:ui
LOOKLOOP_TEST_LARGE=1 node --import tsx --test tests/large-media.test.ts
```

Production requires a Vercel project with a private Blob store (`BLOB_READ_WRITE_TOKEN`), available Sandbox and AI Gateway quota via Vercel identity, a strong server-only `LOOKLOOP_PASSWORD`, and a Redis `REDIS_URL` for chat history. Never check those values into Git. Production does not allow synthetic mode.

Set `LOOKLOOP_FFMPEG_SNAPSHOT` to a snapshot in the same project with `ffmpeg`, `ffprobe`, and `fonts-dejavu-core` installed. This removes package downloads from normal processing. If no snapshot is configured or it has expired, setup uses time-limited official Ubuntu HTTPS repositories. Input videos are staged only after sandbox egress has been disabled.

This MVP is for private testing. It does not publish to social media or generate footage. Remove test clips and rendered files from the project's Blob store when no longer needed.

### Analysis cost and limits

Analysis defaults to `google/gemini-4-hydrogen` with low thinking effort.
[AI Gateway lists Hydrogen](https://vercel.com/ai-gateway/models/google/gemini-4-hydrogen)
from $1.50 (input) and $7.50 (output) per million tokens. The server can set
`LOOKLOOP_ANALYSIS_MODEL` to `google/gemini-3-flash`,
`google/gemini-3.1-flash-lite`, or `google/gemini-3.8-flash`. Changing
models allows a new reel from the same uploads rather than reusing an earlier edit.
Only the compressed analysis proxies go through
AI Gateway; the render uses the original inputs. Long sources are split into
continuous windows of up to 120 seconds for analysis, and their timestamps
are translated back to the original clip. Each window uses a requested 3 fps
and low media resolution, with up to 2,700 output tokens and no SDK retries.
Cost and processing time grow with the amount of footage. Long jobs can still
hit the current server function or sandbox timeout. Actual Gateway cost depends
on routing, provider usage and audio, plus the chat agent's own calls.
Warm instances reuse content-hashed analysis results for 15 minutes. Private
Blob also caches the validated observations for seven days across workers.
The cache does not store media, source filenames or credentials. Expired
cache objects are ignored; operators can delete the `analysis-cache/` prefix
when cleaning up old content.
