import { createHash } from "node:crypto";
import { OpenTelemetry } from "@ai-sdk/otel";
import { get, put } from "@vercel/blob";
import { generateText, NoObjectGeneratedError, Output } from "ai";
import { z } from "zod";
import { footageAnalysisRequest, footageAnalysisSystem } from "../prompts/footage-analysis";
import type { PreparedClip } from "./analysis-proxies";
import {
  clipVisionSchema,
  joinClipAnalysis,
  mapClipAnalysis,
  recoverClipObservation,
  type ClipAnalysis,
  type ClipObservation,
} from "./clip-analysis";
import type { ClipMetadata } from "./plan";
import { noStageLog, type StageLog } from "./timing";

const ANALYSIS_MODEL = "google/gemini-4-hydrogen";
const supportedModels = [ANALYSIS_MODEL, "google/gemini-3-flash", "google/gemini-3.1-flash-lite", "google/gemini-3.8-flash"] as const;
const analysisModelSchema = z.enum(supportedModels);

export function resolveAnalysisModel(value = process.env.LOOKLOOP_ANALYSIS_MODEL) {
  return analysisModelSchema.parse(value ?? ANALYSIS_MODEL);
}
const ANALYSIS_VERSION = "av-v3";
const MAX_PROXY_BYTES = 4_000_000;
const CACHE_TTL = 15 * 60 * 1000;
const CACHE_LIMIT = 48;
const BLOB_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const blobCachePath = (key: string) => `analysis-cache/${ANALYSIS_VERSION}/${key}.json`;
const sampleFps = 3;
// Per inference call. Proxy encoding of long 4K sources happens between calls
// and is bounded by the job's function duration, not this limit.
const MODEL_CALL_TIMEOUT_MS = 180_000;

/**
 * Traces each model call as a span under the active tool call. Passed per call
 * rather than registered globally: eve traces its own model calls, and a global
 * integration would record those twice.
 */
const analysisTelemetry = new OpenTelemetry({
  agentSpanName: ({ functionId, modelId }) => `${functionId} ${modelId}`,
  runtimeContext: true,
});
/** Where a model call sits in the footage, for its trace span. Numbers only. */
type WindowPosition = { clip: number; part: number; startSec: number };

const cached = new Map<string, { expires: number; output: ClipObservation }>();
const cacheRecordSchema = z.object({ expires: z.number(), output: clipVisionSchema });

async function readCachedBlob(key: string, signal: AbortSignal) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return undefined;
  try {
    const record = await get(blobCachePath(key), {
      access: "private",
      useCache: false,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    });
    if (record?.statusCode !== 200 || record.blob.size > 16_384) return undefined;
    const parsed = cacheRecordSchema.parse(await new Response(record.stream).json());
    return parsed.expires > Date.now() ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function saveCachedBlob(key: string, output: ClipObservation, signal: AbortSignal) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return;
  try {
    await put(blobCachePath(key), JSON.stringify({ expires: Date.now() + BLOB_CACHE_TTL, output }), {
      access: "private",
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: "application/json",
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
  } catch {
    /* Cache writes must never fail the edit. */
  }
}

function remember(key: string, output: ClipObservation, expires = Date.now() + CACHE_TTL) {
  while (cached.size >= CACHE_LIMIT) {
    const oldest = cached.keys().next().value;
    if (!oldest) break;
    cached.delete(oldest);
  }
  cached.set(key, { output, expires });
}

type WindowResult = { analysis: ClipAnalysis; cache: "memory" | "blob" | "none" };

async function analyzeWindow(
  clip: ClipMetadata & { analysisVideo: Buffer },
  position: WindowPosition,
  signal: AbortSignal,
): Promise<WindowResult> {
  if (!clip.analysisVideo.length || clip.analysisVideo.length > MAX_PROXY_BYTES) {
    throw new Error("The compressed video proxy exceeds the analysis input limit.");
  }
  signal.throwIfAborted();
  const model = resolveAnalysisModel();
  // Media never stored in the cache. Version and content prevent stale reuse.
  const key = createHash("sha256")
    .update(ANALYSIS_VERSION)
    .update(model)
    .update(String(clip.durationSec))
    .update(clip.analysisVideo)
    .digest("hex");
  const hit = cached.get(key);
  if (hit && hit.expires > Date.now()) {
    cached.delete(key);
    cached.set(key, hit);
    return { analysis: mapClipAnalysis(hit.output, clip), cache: "memory" };
  }
  cached.delete(key);
  const blob = await readCachedBlob(key, signal);
  if (blob) {
    remember(key, blob.output, Math.min(blob.expires, Date.now() + CACHE_TTL));
    return { analysis: mapClipAnalysis(blob.output, clip), cache: "blob" };
  }
  signal.throwIfAborted();

  let output: ClipObservation;
  try {
    ({ output } = await generateText({
      model,
      maxRetries: 0,
      maxOutputTokens: 4000,
      runtimeContext: { ...position, durationSec: clip.durationSec, proxyBytes: clip.analysisVideo.length },
      telemetry: {
        integrations: analysisTelemetry,
        functionId: "footage_analysis",
        // The input is the video proxy itself, which would land in the span as megabytes of base64.
        recordInputs: false,
        includeRuntimeContext: { clip: true, part: true, startSec: true, durationSec: true, proxyBytes: true },
      },
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS)]),
      providerOptions: {
        gateway: { zeroDataRetention: true },
        google: {
          // Gemini 4 rejects "minimal"; low is its supported metadata extraction setting.
          thinkingConfig: { thinkingLevel: model === ANALYSIS_MODEL ? "low" : "minimal" },
          mediaResolution: "MEDIA_RESOLUTION_LOW",
        },
      },
      system: footageAnalysisSystem,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "file",
              data: clip.analysisVideo,
              mediaType: "video/mp4",
              providerOptions: { google: { videoMetadata: { fps: sampleFps } } },
            },
            { type: "text", text: footageAnalysisRequest(clip.durationSec) },
          ],
        },
      ],
      output: Output.object({ name: "fashion_video_timeline", schema: clipVisionSchema }),
    }));
  } catch (err) {
    if (!NoObjectGeneratedError.isInstance(err) || !err.text || err.text.length > 50_000) throw err;
    try {
      output = recoverClipObservation(err.text);
    } catch (cause) {
      if (cause instanceof z.ZodError)
        console.warn(
          "LookLoop analysis shape",
          cause.issues
            .map(issue => issue.path.join("."))
            .slice(0, 10)
            .join(", "),
        );
      throw err;
    }
  }

  const result = mapClipAnalysis(output, clip);
  remember(key, output);
  await saveCachedBlob(key, output, signal);
  return { analysis: result, cache: "none" };
}

/** `log` records each analysis call: clip, window, duration, and whether a cache answered it. */
export async function analyzeVisuals(clips: PreparedClip[], signal?: AbortSignal, log: StageLog = noStageLog): Promise<ClipAnalysis[]> {
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  const output: ClipAnalysis[] = new Array(clips.length);
  let index = 0;
  let firstFailure: { cause: unknown } | undefined;
  const consume = async () => {
    try {
      while (index < clips.length) {
        combined.throwIfAborted();
        const i = index++;
        const prepared = clips[i];
        if (!prepared) break;
        const { analysisParts, ...clip } = prepared;
        const parts = [];
        for await (const { startSec, durationSec, video } of analysisParts()) {
          combined.throwIfAborted();
          const callStart = performance.now();
          const position = { clip: i + 1, part: parts.length + 1, startSec };
          const { analysis, cache } = await analyzeWindow({ ...clip, durationSec, analysisVideo: video }, position, combined);
          log("analysis-call", performance.now() - callStart, { clip: i + 1, part: parts.length + 1, proxyBytes: video.length, cache });
          parts.push({ startSec, analysis });
          combined.throwIfAborted();
        }
        output[i] = joinClipAnalysis(clip, parts);
      }
    } catch (cause) {
      firstFailure ??= { cause };
      controller.abort();
    }
  };
  await Promise.all([consume(), consume()]);
  if (firstFailure) throw firstFailure.cause;
  return output;
}
