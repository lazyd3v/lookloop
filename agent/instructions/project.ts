import { calls } from "eve/events";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { projectContext } from "../../lib/studio/context";
import { loadProject } from "../../lib/studio/project";
import { projectIdOf } from "../../lib/studio/session";

const STUDIO_TOOLS = new Set(["analyze_footage", "render_edit", "offer_music"]);

/**
 * The project's current clips, saved analysis, and recent renders, read from
 * storage. Refreshed each turn and after each finished analysis, music pick or render.
 */
export default defineDynamic(async ctx => {
  const projectId = projectIdOf(ctx.session.auth);
  const finished = calls(ctx.view).filter(call => STUDIO_TOOLS.has(call.name) && call.state === "completed").length;
  const context = await ctx.memo(["project", projectId, ctx.turn?.id ?? null, finished], async () =>
    projectContext(await loadProject(projectId)),
  );
  return defineInstructions({ content: context, role: "system" });
});
