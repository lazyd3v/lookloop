// Analyzes clips, asks `createPlan` for a cut, and renders it, through the
// same public entry points the studio tools use. Each stages the clips in its
// own media VM, as an analysis and a later render do in production.
import type { PreparedClip } from "../../lib/pipeline/analysis-proxies";
import { analyzeSources, renderReel } from "../../lib/pipeline/media";
import { validatePlan, type ReelPlan, type SourceClip } from "../../lib/pipeline/plan";
import type { LoadSource } from "../../lib/pipeline/staging";
import type { MediaMode } from "../../lib/pipeline/vm/media-vm";

export async function produceReel(
  clips: SourceClip[],
  load: LoadSource,
  createPlan: (prepared: PreparedClip[]) => Promise<ReelPlan>,
  mode: MediaMode,
): Promise<{ plan: ReelPlan; video: Buffer }> {
  const plan = await analyzeSources(clips, load, async prepared => validatePlan(await createPlan(prepared), prepared), mode);
  return { plan, video: (await renderReel(clips, plan, load, mode)).video };
}
