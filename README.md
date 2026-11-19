# LookLoop

A private MVP for turning 3–6 clips into one 15–30 second portrait Reel. Upload MP4 or MOV (max 100 MB per clip and 350 MB combined), generate, preview, and download.

## How it works

- **Next.js** hosts the upload/results UI and authenticated API. Input videos, job state, and output MP4s persist in **private Vercel Blob**.
- **Vercel Sandbox + FFmpeg** probes the clips, extracts representative images, then renders a 720×1280 H.264 MP4.
- **AI SDK + Vercel AI Gateway** analyze the samples. **Eve** uses the observations to produce the edit and chooses a results layout. Source files and credentials are not given to the editing agent.
- **json-render** displays the results using a validated component catalog. The video component receives its resource URL from trusted application code.

## Local development

Use Node.js 24 and `npm ci`. To test without calling live inference or a sandbox, use local FFmpeg and synthetic clips:

```sh
LOOKLOOP_LOCAL_FFMPEG=1 LOOKLOOP_SYNTHETIC=1 npm run dev
npm run typecheck
npm run test:media
```

Production requires a Vercel project with a private Blob store (`BLOB_READ_WRITE_TOKEN`), available Sandbox and AI Gateway quota via Vercel identity, plus strong server-only `LOOKLOOP_PASSWORD` and `LOOKLOOP_EVE_SECRET` values. Never check those values into Git. Production does not allow synthetic mode.

Set `LOOKLOOP_FFMPEG_SNAPSHOT` to a snapshot in the same project with `ffmpeg`, `ffprobe`, and `fonts-dejavu-core` installed. This removes package downloads from normal processing. If no snapshot is configured or it has expired, setup uses time-limited official Ubuntu HTTPS repositories. Input videos are staged only after sandbox egress has been disabled.

This MVP is for private testing. It does not publish to social media or generate footage. Remove test clips and rendered files from the project's Blob store when no longer needed.
