import { defineTool } from "eve/tools";
import { analyzeDescription } from "../../lib/prompts/studio-tools";
import { analyzeFootage, analyzeInput } from "../../lib/studio/analyze";
import { progressLabel } from "../../lib/studio/progress";
import { projectIdOf } from "../../lib/studio/session";

export default defineTool({
  description: analyzeDescription,
  inputSchema: analyzeInput,
  label: {
    start: () => "Analyzing footage",
    delta: (_input, partial) => progressLabel(partial) ?? "",
    complete: (_input, output) => {
      const fresh = (output as { analyzedNow?: unknown[] }).analyzedNow?.length ?? 0;
      return fresh ? `Analyzed ${fresh} clip${fresh === 1 ? "" : "s"}` : "Footage already analyzed";
    },
  },
  async *execute(input, ctx) {
    yield* analyzeFootage(projectIdOf(ctx.session.auth), input, ctx.abortSignal);
  },
});
