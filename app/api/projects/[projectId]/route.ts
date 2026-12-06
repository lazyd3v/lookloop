import { type NextRequest, NextResponse } from "next/server";
import { authorized } from "@/lib/server/access";
import { validJobId } from "@/lib/server/media-paths";
import { loadProject, publicProject } from "@/lib/studio/project";

export async function GET(req: NextRequest, context: { params: Promise<{ projectId: string }> }) {
  if (!authorized(req)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { projectId } = await context.params;
  if (!validJobId(projectId)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  const project = await loadProject(projectId);
  const headers = { "Cache-Control": "no-store" };
  return NextResponse.json(
    project ? publicProject(project) : { id: projectId, clips: [], renders: [], musicCandidates: {}, soundtrack: null },
    { headers },
  );
}
