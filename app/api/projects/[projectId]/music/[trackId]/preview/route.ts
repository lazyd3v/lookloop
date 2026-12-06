import { type NextRequest, NextResponse } from "next/server";
import { EpidemicError, previewUrl } from "@/lib/music/epidemic";
import { authorized } from "@/lib/server/access";
import { validJobId } from "@/lib/server/media-paths";
import { loadProject } from "@/lib/studio/project";

/**
 * A short-lived HLS preview link for a track the editor offered in this
 * project. Only offered tracks can be previewed, since previews can cost
 * credits on some Epidemic Sound plans; the link is fetched on first play.
 */
export async function GET(req: NextRequest, context: { params: Promise<{ projectId: string; trackId: string }> }) {
  if (!authorized(req)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { projectId, trackId } = await context.params;
  if (!validJobId(projectId) || !validJobId(trackId)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const project = await loadProject(projectId);
  if (!project?.musicCandidates[trackId] && project?.soundtrack?.trackId !== trackId) {
    return NextResponse.json({ error: "Not found." }, { status: 404 });
  }
  try {
    return NextResponse.json({ url: await previewUrl(trackId) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    const message = error instanceof EpidemicError ? error.message : "The preview is unavailable.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
