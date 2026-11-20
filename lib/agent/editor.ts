import { getVercelOidcToken } from "@vercel/oidc";
import { Client } from "eve/client";
import { z } from "zod";
import { checkClips, MIN_REEL_SECONDS, MIN_REEL_SOURCE_CLIPS, reelPlanSchema, validatePlan, type ClipMetadata, type ReelPlan, type ClipCutConstraints } from "../pipeline/plan";
import type { ClipAnalysis } from "../pipeline/vision";
import { reelLayoutSchema } from "../reel-catalog";

const outputSchema = z.object({ plan: reelPlanSchema, layout: reelLayoutSchema });
type EditorOutput = z.infer<typeof outputSchema>;
export type ReelLayout = EditorOutput["layout"];
export type EditorInput = { intent?: string; clips: ClipMetadata[]; visuals: ClipAnalysis[] };

export class InsufficientUsableFootageError extends Error {
  constructor(clips: number, seconds: number) {
    super(clips < MIN_REEL_SOURCE_CLIPS
      ? `Usable footage was found in ${clips} of your clips. Add steadier footage so at least ${MIN_REEL_SOURCE_CLIPS} clips can be used.`
      : `Only ${Math.floor(seconds * 10) / 10} seconds of usable footage remained. Add longer, steadier clips to reach ${MIN_REEL_SECONDS} seconds.`);
    this.name = "InsufficientUsableFootageError";
  }
}

type EditorOptions = { baseUrl?: string; signal?: AbortSignal; operationId?: string };

function configuredBaseUrl() {
  return process.env.LOOKLOOP_EVE_URL ??
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : `http://127.0.0.1:${process.env.PORT ?? 3000}`);
}

async function makeClient(options: EditorOptions) {
  const baseUrl = options.baseUrl ?? configuredBaseUrl();
  const secret = process.env.LOOKLOOP_EVE_SECRET;
  const token = await getVercelOidcToken().catch(() => undefined);
  if ((!secret || secret.length < 32) && !token) {
    throw new Error("The editing agent is not configured. Set a 32-character LOOKLOOP_EVE_SECRET or enable Vercel OIDC.");
  }
  const bypass = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  return new Client({
    baseUrl,
    auth: secret && secret.length >= 32 ? { bearer: secret } : { vercelOidc: { token: token! } },
    headers: {
      ...(bypass ? { "x-vercel-protection-bypass": bypass } : {}),
      ...(token && secret && secret.length >= 32 ? { "x-vercel-trusted-oidc-idp-token": token } : {}),
    },
  });
}

function parseEdit(data: unknown, clips: ClipMetadata[], limits: ClipCutConstraints[]): { plan: ReelPlan; layout: ReelLayout } {
  const output = outputSchema.parse(data);
  if (new Set(output.layout).size !== 5) throw new Error("Layout must contain each of its five allowed keys exactly once.");
  return { plan: validatePlan(output.plan, clips, limits), layout: output.layout };
}

export async function planEdit(input: EditorInput, options: EditorOptions = {}): Promise<{ plan: ReelPlan; layout: ReelLayout }> {
  checkClips(input.clips);
  const byClip = new Map(input.visuals.map((entry) => [entry.clipId, entry]));
  if (input.clips.some(({ id }) => !byClip.has(id))) throw new Error("Visual analysis is missing a clip.");
  const data = input.clips.map(({ id, durationSec, width, height }) => {
    const { shotType, description, moments, usableWindows, avoidWindows, audio } = byClip.get(id)!;
    return { clipId: id, durationSec, width, height, shotType, description, moments, usableWindows, avoidWindows, audio };
  });
  const usableSourceClips = data.filter(clip => clip.usableWindows.length > 0);
  const usableSeconds = usableSourceClips.reduce((total, clip) =>
    total + clip.usableWindows.reduce((seconds, w) => seconds + w.endSec - w.startSec, 0), 0);
  if (usableSourceClips.length < MIN_REEL_SOURCE_CLIPS || usableSeconds < MIN_REEL_SECONDS - 1e-6) {
    throw new InsufficientUsableFootageError(usableSourceClips.length, usableSeconds);
  }
  const message = `Edit the following footage into one Reel. This JSON contains only the studio brief and observed source properties:\n${JSON.stringify({ brief: input.intent?.slice(0, 700) ?? "", clips: data })}`;
  const client = await makeClient(options);
  const timeout = AbortSignal.timeout(90_000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  const { session, delivery } = await client.sessions.create<EditorOutput>({
    message, outputSchema, signal,
    ...(options.operationId ? { operationId: options.operationId } : {}),
  });
  try {
    const first = await delivery.result({ signal });
    if (first.status !== "completed" || !first.data) throw new Error("The editing agent did not return a usable plan.");
    try {
      return parseEdit(first.data, input.clips, data);
    } catch (error) {
      const detail = error instanceof z.ZodError ? "The object did not satisfy the output schema." :
        error instanceof Error ? error.message : "The cuts did not pass validation.";
      const retry = await session.send<EditorOutput>(
        `Correct the complete plan. Validation failed: ${detail} Return the full corrected structured result.`,
        { outputSchema, signal },
      );
      const repaired = await retry.result({ signal });
      if (repaired.status !== "completed" || !repaired.data) throw new Error("The editing agent could not repair the plan.");
      return parseEdit(repaired.data, input.clips, data);
    }
  } finally {
    // No media is sent to Eve. Retire the short-lived session so only the
    // validated reel data saved by the application survives World retention.
    try {
      await session.end({ reason: "LookLoop reel planning finished", signal: AbortSignal.timeout(4_000) });
    } catch { /* Eve also expires idle sessions automatically. */ }
  }
}
