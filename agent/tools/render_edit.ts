import { defineTool } from "eve/tools";
import { renderDescription } from "../../lib/prompts/studio-tools";
import { progressLabel } from "../../lib/studio/progress";
import { renderEdit, renderInput } from "../../lib/studio/render";
import { projectIdOf } from "../../lib/studio/session";

export default defineTool({
  description: renderDescription,
  inputSchema: renderInput,
  label: {
    start: ({ title }) => `Rendering “${title}”`,
    delta: (_input, partial) => progressLabel(partial) ?? "",
    complete: (_input, output) => {
      const { durationSec, shots } = output as { durationSec?: number; shots?: number };
      return typeof durationSec === "number"
        ? `Rendered ${durationSec.toFixed(1)} s · ${shots} shot${shots === 1 ? "" : "s"}`
        : "Rendered the edit";
    },
  },
  async *execute(input, ctx) {
    yield* renderEdit(projectIdOf(ctx.session.auth), input, ctx.abortSignal);
  },
});
