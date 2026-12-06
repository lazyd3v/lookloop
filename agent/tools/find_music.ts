import { defineTool } from "eve/tools";
import { findMusic, findMusicInput } from "../../lib/music/tools";
import { findMusicDescription } from "../../lib/prompts/music-tools";

export default defineTool({
  description: findMusicDescription,
  inputSchema: findMusicInput,
  label: {
    start: () => "Looking for music on Epidemic Sound",
    complete: (_input, output) => {
      const { matches, trending } = output as { matches?: unknown[]; trending?: { tracks: unknown[] }[] };
      const count = (matches?.length ?? 0) + (trending ?? []).reduce((sum, list) => sum + list.tracks.length, 0);
      return `Found ${count} tracks`;
    },
  },
  async execute(input, ctx) {
    return findMusic(input, ctx.abortSignal);
  },
});
