# LookLoop

A private MVP for turning 3–6 clips into one 15–30 second portrait Reel. Upload MP4 or MOV (max 1 GB per clip and 1 GB combined), generate, preview, and download.

## How it works

- **Next.js** hosts the upload/results UI and authenticated API. Input videos, job state, and output MP4s persist in **private Vercel Blob**. The same browser restores the selected uploads after closing or refreshing the page. If an in-progress upload was interrupted, only files that did not finish may need transferring again. Clearing the browser selection does not delete private uploads. The project remains subject to its Vercel Hobby storage and transfer quotas.
- **Vercel Sandbox + FFmpeg** probes the clips, makes small analysis MP4s, then renders from the originals a 720×1280 H.264 MP4.
- **AI SDK + Vercel AI Gateway** analyze continuous low-resolution video and source audio. **Eve** uses the observations to produce the edit and chooses a results layout. Source files and credentials are not given to the editing agent.
- **json-render** displays the results using a validated component catalog. The video component receives its resource URL from trusted application code.

## Local development

Use Node.js 24 and `npm ci`. To test without calling live inference or a sandbox, use local FFmpeg and synthetic clips:

```sh
LOOKLOOP_LOCAL_FFMPEG=1 LOOKLOOP_SYNTHETIC=1 npm run dev
npm run typecheck
npm run test:media
npm run test:ui
LOOKLOOP_TEST_LARGE=1 node --import tsx --test tests/large-media.test.ts
```

Production requires a Vercel project with a private Blob store (`BLOB_READ_WRITE_TOKEN`), available Sandbox and AI Gateway quota via Vercel identity, plus strong server-only `LOOKLOOP_PASSWORD` and `LOOKLOOP_EVE_SECRET` values. Never check those values into Git. Production does not allow synthetic mode.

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
AI Gateway; the render uses the original inputs. A reel analyzes at most
six 120-second clips, one bounded request each, with a requested 3 fps and
low media resolution, at most 2,700 output tokens per clip, and no SDK
retries. Using Google's 70 video tokens per frame as an estimate, six
maximum-length clips represent about 151,200 video tokens (about $0.23 at
Hydrogen's listed base rate), before audio and prompt tokens. The configured
output limit adds at most 16,200 tokens (about $0.12 at that rate) across
six clips; this excludes Eve's separate editing call. Actual Gateway cost
depends on routing, provider usage and audio; enforce account-wide hard
spending limits in AI Gateway.
Warm instances reuse content-hashed analysis results for 15 minutes. Private
Blob also caches the validated observations for seven days across workers.
The cache does not store media, source filenames or credentials. Expired
cache objects are ignored; operators can delete the `analysis-cache/` prefix
when cleaning up old content.
