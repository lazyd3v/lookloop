# LookLoop: guide for coding agents

LookLoop is a private studio for editing vertical videos by chatting with an AI editor. It is one Next.js 16 app (App Router, React 19) with an [eve](https://eve.dev) agent, deployed on Vercel. `README.md` explains how the product works; this file covers how to work in the code.

## Commands

Use Node 24 (`engines` requires it; eve does not run on older versions) and npm.

```sh
npm run check     # typecheck, Biome, Knip, tests: exactly what CI runs. Run before finishing.
npm run lint:fix  # apply Biome formatting and safe lint fixes
npm test          # every tests/**/*.test.ts; media tests need ffmpeg and ffprobe on PATH
npm run build     # Next production build; also compiles the eve agent
LOOKLOOP_LOCAL_FFMPEG=1 LOOKLOOP_SYNTHETIC=1 npm run dev   # local run without sandbox or Gemini
```

`npm run check` fails on lint warnings, unused exports, unused files and unused dependencies. A lefthook pre-commit hook runs Biome on staged files.

## Before writing code

- **Next.js and eve APIs change often.** Read the version-matched docs in `node_modules/next/dist/docs/` and `node_modules/eve/docs/` instead of relying on memory. The same goes for `node_modules/ai/docs/` (AI SDK 7) and the `@vercel/sandbox` type definitions.
- **Never call the Epidemic Sound `/download` endpoint** in tests, scripts or experiments. Each call costs credits. Search and metadata are free.
- **Never create real Vercel sandboxes from tests.** Fake the `MediaVM` interface or the sandbox command object, as `tests/direct-download.test.ts` and `tests/pipeline-robustness.test.ts` do.
- **Do not read out or edit `.env.local`.**

## Layout

| Path | What lives there |
|---|---|
| `agent/` | The eve agent. eve finds files here by name and location: `agent.ts`, `instructions.md`, `instructions/*.ts`, `tools/*.ts`, `channels/*.ts`. Do not move or rename them. Tool files are thin wrappers; the logic is in `lib/`. |
| `app/` | Next.js routes and the studio UI (`app/studio/`). Each component has a co-located `*.module.css`. |
| `lib/prompts/` | All text written for a model to read. See "Prompts". |
| `lib/studio/` | The `analyze_footage` and `render_edit` tool logic (`analyze.ts`, `render.ts`), progress streaming, project state. |
| `lib/music/` | Epidemic Sound client and the two music tools. |
| `lib/pipeline/` | Media work: staging originals, analysis proxies, rendering, Gemini analysis. See "Pipeline". |
| `lib/server/` | Access cookie, Blob storage, video responses. |
| `lib/client/` | Browser-only helpers. |
| `tests/` | `node --test` suites run through tsx. Shared helpers in `tests/helpers/`. |

## Conventions

- **TypeScript** is strict with `noUncheckedIndexedAccess`. Handle the `undefined` case properly (destructure and check, `for...of`, an early throw with a useful message). Use `!` only where the invariant is local and obvious; it is allowed freely in tests.
- **Every promise is awaited or explicitly handled.** The floating-promise lint rule is an error.
- **Export only what another file imports.** Knip fails the check otherwise. No barrel files and no re-exports kept for compatibility.
- **One responsibility per file.** Prefer adding a file next to its siblings over growing one past roughly 300 lines. Do not create a folder for one or two small files.
- **Client bundle.** Client components import only from `lib/client/`, `lib/server/media-paths`, `lib/studio/progress-label`, `lib/studio/session`, and types from `lib/studio/project`. Nothing they import may pull in server-only modules (sandbox, Blob, `fs`, `child_process`).
- **Lint suppressions** need a reason in the comment. Do not turn a rule off globally to get past one finding.
- **Tests.** A behaviour change comes with a test. New files matching `tests/**/*.test.ts` run automatically.

## CSS

- Component styles go in a CSS Module next to the component (`chat-panel.tsx` and `chat-panel.module.css`), referenced as `styles.name`.
- `app/globals.css` holds only the UI SDK layer import, design tokens, element resets, and the few classes shared across components (`.muted`, `.button`, `.primary`, `.icon-button`, `.small`, `.spinner`). Add to it only for something truly global.
- Nothing in `npm run check` catches a misspelled `styles.name`; it silently becomes `undefined`. Check class names by hand when renaming.
- Use design tokens (`var(--…)`) from `globals.css` instead of new hard-coded colours where one fits.

## Prompts

- Any wording a model reads lives in `lib/prompts/`: tool descriptions, instructional `.describe()` text, notes and errors that tell the model what to do next, the footage-analysis prompt, and the per-project context. These files have no imports, so they are safe anywhere.
- The agent's system prompt is `agent/instructions.md`, where eve loads it from.
- Short `.describe()` strings that only say what a value is stay inline with their zod schema. Guidance on when or how to choose a value goes in `lib/prompts/`.
- Templates are functions that take typed values and return a string. Keep data loading and control flow out of `lib/prompts/`.
- Treat prompt edits as behaviour changes: make them deliberately, not as tidy-ups during a refactor.
- The footage-analysis prompt is not part of the analysis cache key. After editing it, bump `ANALYSIS_VERSION` in `lib/pipeline/vision.ts`, or cached results from the old prompt are reused for up to 7 days.

## Pipeline

Dependencies point one way, lowest first. Keep it free of import cycles, type-only ones included.

1. `vm/media-vm.ts`: the `MediaVM` contract, `CommandFailedError`, `CommandTimeoutError`, the shared command timeout. `timing.ts`, `timeline.ts`, `plan.ts` are also leaves.
2. `vm/source-parts.ts`, `vm/local.ts`, `vm/sandbox.ts`: the two VM implementations.
3. `ffmpeg.ts`, `direct-download.ts`.
4. `staging.ts`: getting originals into the VM, disk room, probing.
5. `analysis-proxies.ts`, `render.ts`.
6. `media.ts`: the entry points (`analyzeSources`, `renderReel`, `mixReel`).

`clip-analysis.ts` (schema and mapping, no network imports) and `vision.ts` (Gemini calls and caching) sit beside this chain.

Rules that matter here:

- **Sandbox network policy stays in `vm/sandbox.ts`.** Media sandboxes have no network access except the Blob host while originals download. Review any change to that file with this in mind.
- **Presigned URLs and credentials never reach logs or error messages.** Sandbox stderr is redacted before it is attached to an error; keep it that way when adding commands.
- **Error types carry meaning.** `UnreadableClipError` is only for ffprobe or ffmpeg rejecting a file; it tells the creator to re-export the clip. Infrastructure failures (timeouts, transport errors, sandbox setup) must surface as themselves.
- **Every VM command has a time limit** (`COMMAND_TIMEOUT_MS`), in both the local and sandbox VMs.
- **Timing logs** (`LookLoop timing …`) carry durations and counts only: no filenames, URLs or content.

## Tracing

- Traces go to Vercel Agent Runs. `agent/instrumentation/otel.ts` records conversation content in every environment.
- Spans started while a tool runs nest under its `execute_tool` span. Every `stageLogger` stage becomes a span (`lookloop.pipeline`), so new pipeline stages are traced by logging them.
- Keep `@opentelemetry/api` pinned to the version eve bundles (see `npm ls @opentelemetry/api`). If it is newer, it rejects eve's global tracer provider and every span silently becomes a no-op. Keep `@ai-sdk/otel` on the version that matches `ai`.
- Model calls made inside tools pass their own `telemetry.integrations`. Do not call `registerTelemetry`: eve already traces its own model calls, so a global integration records them twice.
- Never record media bytes in a span. Calls that send video set `recordInputs: false`.

## Git

- CI (`.github/workflows/ci.yml`) runs `npm run check` on every push and pull request.
- Keep formatter-only changes, pure moves and behaviour changes in separate commits.
