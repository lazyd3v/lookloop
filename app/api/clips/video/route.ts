import type { NextRequest } from "next/server";
import { authorized } from "@/lib/server/access";
import { validClipPath, videoExtension } from "@/lib/server/media-paths";
import { videoResponse } from "@/lib/server/video-response";

// Streams an uploaded source clip back for the preview player.
export async function GET(req: NextRequest) {
  if (!authorized(req)) return new Response(null, { status: 401 });
  const pathname = req.nextUrl.searchParams.get("pathname") ?? "";
  if (!validClipPath(pathname)) return new Response(null, { status: 404 });
  const quicktime = videoExtension(pathname) === "mov";
  return videoResponse(req, pathname, {
    contentType: quicktime ? "video/quicktime" : "video/mp4",
    filename: quicktime ? "clip.mov" : "clip.mp4",
  });
}
