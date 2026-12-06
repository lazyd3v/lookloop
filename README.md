# LookLoop

A private studio for editing vertical videos by chatting with an AI editor. Sign in, attach MP4 or MOV clips, and describe the edit. The editor watches the footage, explains what it sees, renders a 9:16 MP4, and plays it in the preview panel. Ask for changes and it renders a new version. LookLoop does not impose a file-size, footage-duration, resolution, clip-count, or reel-length limit. Uploaded footage still needs to be decodable, and storage, compute, and request limits of the hosting and model providers still apply.

## How it works

- **Layout.** The preview panel is on the left: a player, the selected render's shot list, and a bin of renders and source clips. The chat is on the right. Each project is one conversation, and the browser remembers the current project.
- **Agent: [eve](https://eve.dev).** The agent lives in `agent/`: `agent.ts` (`openai/gpt-6-luna` through AI Gateway, high reasoning effort with detailed reasoning summaries, no built-in shell or file tools), `instructions.md` (the system prompt), and `instructions/project.ts`, which adds the project's clips, saved analysis and recent renders from storage before each model call. It has four tools in `agent/tools/` (logic in `lib/studio/analyze.ts`, `lib/studio/render.ts` and `lib/music/`; the FFmpeg and Gemini steps they call are in `lib/pipeline/`):
  - `analyze_footage` loads the clips into an FFmpeg sandbox, makes small proxies, and has Gemini log shot types, moments, usable and avoid windows, and audio.
  - `render_edit` validates a cut plan against that analysis and renders a 720×1280 H.264 MP4 from the original files, cutting up to four shots at once.
  - `find_music` searches Epidemic Sound (today's "Now Trending" and "Viral Reels" collections plus catalog matches). It's free and downloads nothing.
  - `offer_music` is an eve workflow tool. It offers three tracks as a picker in the chat, with HLS previews and a "No music" option, and pauses durably on `ctx.ask` until the creator answers. It then downloads only the chosen track, stores it once at `music/<trackId>.mp3`, and saves it as the project's soundtrack. `render_edit` mixes it under the cut: looped if short, faded out at the end, trimmed to the reel.
  The analysis and render tools are async generators: each progress step ("Cutting shot 3 of 5") streams to the chat as the call's label.
- **Prompts.** Apart from `agent/instructions.md`, which eve loads from that path, the text models read lives in `lib/prompts/`: the tool descriptions, longer input field guidance, result notes and model-directed errors for the studio tools (`studio-tools.ts`) and music tools (`music-tools.ts`), the wording around the per-turn project state (`project-context.ts`), and Gemini's footage-analysis prompt (`footage-analysis.ts`). The analysis cache key doesn't include that prompt, so bump `ANALYSIS_VERSION` in `lib/pipeline/vision.ts` when a change should invalidate cached analyses.
- **Chat: eve's web integration.** `withEve` in `next.config.ts` mounts the agent at `/eve/v1`. The chat panel uses `useEveAgent` from `eve/react` and renders eve's message parts: reasoning as a collapsible "Thinking" block, each tool call as a live task row, then the reply. eve keeps each conversation as a durable server-side session; the browser stores only the session id per project and replays the conversation on load. No chat database is needed.
- **Auth.** `agent/channels/eve.ts` admits browser requests that carry LookLoop's signed access cookie and an `x-lookloop-project` header. The project id becomes a caller attribute that the tools and instructions read, and a session stays bound to the project it started with.
- **Storage.** Uploads go straight to **private Vercel Blob** (`/api/uploads`). Before sending a message with clips, the chat attaches them with `POST /api/projects/<id>/clips`, which checks each handle against storage. Project state (clips, analysis, renders) is stored at `projects/<id>.json`. Renders are stored at `reels/<id>.mp4` and stream with range support.
- **One sandbox per project, with a disk that persists.** With `LOOKLOOP_FFMPEG_SNAPSHOT` set, each project (one conversation) has one named sandbox for all its analyses and renders, so each original is downloaded from Blob once. It keeps running while in use and stops about 10 minutes after the last tool call; stopping saves its disk. The next call resumes it with the originals still there (measured: about 8 s to save and 3 s to resume with 5 GB on disk). The saved disk is kept for 7 days after the last use (`KEEP_DISK_MS`); after that the next call starts with an empty disk and downloads the originals again. A staged copy whose size doesn't match the upload is replaced. If space runs low, the least recently used originals are removed until the incoming originals plus 4 GB of headroom fit (an original of unknown size gets the headroom only; studio clips always carry their size). If `df`'s output can't be read, nothing more is removed, the call carries on, and the timing log records `disk-check-unreadable`. Each call works in its own directory. If this sandbox can't be used, the call falls back to a one-shot sandbox.
- **Cuts are reused.** A render with music also stores its picture-only cut (`cuts/<key>.mp4`, keyed by the shots). Rendering the same shots again, or calling `render_edit` with `fromRenderId`, only lays the soundtrack on the stored cut: no originals are staged and nothing is cut again. Dropping the music from an existing cut needs no sandbox at all.
- **Run time.** eve runs its functions at the plan's maximum duration. Very long footage can still hit the function or sandbox timeout. Each media command (one probe, one FFmpeg step, one download batch) is killed after 15 minutes (`COMMAND_TIMEOUT_MS`), by the sandbox itself or locally, so a hung FFmpeg can't keep a warm sandbox alive. That, like any other sandbox failure, is reported as a processing error; only FFmpeg or ffprobe rejecting a file is reported as an unreadable clip.

## Local development

Use Node.js 24 (eve requires it) and `npm ci`. `npm run dev` starts Next.js and the eve agent together. To test without Gemini analysis or a sandbox, use local FFmpeg and synthetic analysis. The chat model still runs through AI Gateway.

```sh
vercel env pull   # AI Gateway credentials (VERCEL_OIDC_TOKEN) for the chat model
LOOKLOOP_LOCAL_FFMPEG=1 LOOKLOOP_SYNTHETIC=1 npm run dev
npm run typecheck
npm test          # every tests/**/*.test.ts; the media tests need ffmpeg and ffprobe on PATH
npm run check     # typecheck, Biome (lint and format check), Knip, then the tests, as CI runs them
npm run lint:fix  # apply Biome's formatting and safe lint fixes
LOOKLOOP_TEST_LARGE=1 node --import tsx --test tests/large-media.test.ts
```

`npm install` sets up a lefthook pre-commit hook that runs Biome on staged files and re-stages its fixes.

Production requires a Vercel project with a private Blob store (`BLOB_READ_WRITE_TOKEN`), available Sandbox and AI Gateway quota via Vercel identity, and a strong server-only `LOOKLOOP_PASSWORD`. Never check those values into Git. Production does not allow synthetic mode.

Music needs `EPIDEMIC_SOUND_API_KEY`, a server-only Epidemic Sound partner API key. Search, collections and metadata are free. A preview is free on paid plans and costs 100 credits on the Free plan; it is requested only when the creator presses play. Each download call costs 1,000 credits, so a track is downloaded only after the creator picks it, and never again once it is stored. Downloads of reels with music are reported to Epidemic Sound as `LOCAL` exports.

Set `LOOKLOOP_FFMPEG_SNAPSHOT` to a snapshot in the same project with `ffmpeg`, `ffprobe`, and `fonts-dejavu-core` installed. This removes package downloads from normal processing. If no snapshot is configured or it has expired, setup uses time-limited official Ubuntu HTTPS repositories. Media sandboxes start with no network access.

**Getting originals into the sandbox.** For each original not already staged, the server issues a read-only presigned URL scoped to that one blob. The URL expires after two minutes plus the batch size at 10 MB/s, at most 30 minutes. The sandbox's network policy is then set to allow exactly the Blob store's host, taken from that URL; every other destination stays blocked. The sandbox downloads all missing originals at once with parallel `curl` range requests (32 MB ranges, 16 in flight) and checks every range and the final size before renaming the file into place. In a measured run, 1.7 GB of iPhone 4K footage took about 8 s this way, against 46 s relayed through a function. Any clip that can't be presigned or downloaded is relayed through the server function in 16 MB parts as before. Local mode (`LOOKLOOP_LOCAL_FFMPEG=1`) always uses the relay. No Blob token or other long-lived credential enters the sandbox, and presigned URLs are never logged. A failed media command's error carries its exit code and the end of its stderr, with every URL replaced by `[url]`; download commands discard curl's stderr and their errors altogether.

**Timing logs.** Both tools log one `LookLoop timing` line per stage (sandbox ready, disk room and evictions, each clip staged with bytes and method, each proxy, each analysis call, each shot, join, save, done) with durations and counts only.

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
and low media resolution, with up to 4,000 output tokens and no SDK retries.
Cost and processing time grow with the amount of footage. Long jobs can still
hit the current server function or sandbox timeout. Actual Gateway cost depends
on routing, provider usage and audio, plus the chat agent's own calls.
Warm instances reuse content-hashed analysis results for 15 minutes. Private
Blob also caches the validated observations for seven days across workers.
The cache does not store media, source filenames or credentials. Expired
cache objects are ignored; operators can delete the `analysis-cache/` prefix
when cleaning up old content.
