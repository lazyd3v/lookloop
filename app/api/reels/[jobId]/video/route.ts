import { createHash } from "node:crypto";
import { after, NextRequest } from "next/server";
import { reportExport } from "@/lib/music/epidemic";
import { authorized } from "@/lib/server/access";
import { reelPath, validJobId } from "@/lib/server/media-paths";
import { videoResponse } from "@/lib/server/video-response";
import { loadProject } from "@/lib/studio/project";

export async function GET(req: NextRequest, context: { params: Promise<{ jobId: string }> }) {
  if (!authorized(req)) return new Response(null, { status: 401 });
  const { jobId } = await context.params;
  if (!validJobId(jobId)) return new Response(null, { status: 404 });
  const download = req.nextUrl.searchParams.get("download") === "1";
  const projectId = req.nextUrl.searchParams.get("project") ?? "";
  // Epidemic Sound asks partners to report each export that uses its music.
  // A download that starts from the first byte counts as one local export.
  if (download && validJobId(projectId) && !/^bytes=(?!0-)/.test(req.headers.get("range") ?? "")) {
    after(async () => {
      const render = (await loadProject(projectId).catch(() => null))?.renders.find(r => r.id === jobId);
      if (render?.music)
        await reportExport(
          [render.music.trackId],
          createHash("sha256")
            .update("lookloop:" + projectId)
            .digest("hex")
            .slice(0, 32),
        );
    });
  }
  return videoResponse(req, reelPath(jobId), {
    contentType: "video/mp4",
    filename: "lookloop-reel.mp4",
    download,
  });
}
