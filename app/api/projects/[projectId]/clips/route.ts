import { type NextRequest, NextResponse } from "next/server";
import { authorized, validOrigin } from "@/lib/server/access";
import { validJobId } from "@/lib/server/media-paths";
import { attachClips, emptyProject, loadProject, publicProject, saveProject } from "@/lib/studio/project";

/**
 * Attaches clips the browser finished uploading to the project, after checking
 * each one exists in private storage. The chat then tells the agent about them.
 */
export async function POST(req: NextRequest, context: { params: Promise<{ projectId: string }> }) {
  if (!authorized(req) || !validOrigin(req)) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  const { projectId } = await context.params;
  if (!validJobId(projectId)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  const body = (await req.json().catch(() => null)) as { clips?: unknown } | null;
  const project = (await loadProject(projectId)) ?? emptyProject(projectId);
  const { added, problems } = await attachClips(project, body?.clips);
  await saveProject(project);
  return NextResponse.json(
    { project: publicProject(project), added: added.map(({ id, name }) => ({ id, name })), problems },
    { headers: { "Cache-Control": "no-store" } },
  );
}
