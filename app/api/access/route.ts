import { type NextRequest, NextResponse } from "next/server";
import { accessCookie, accessRequired, authorized, matches, password, validOrigin } from "@/lib/server/access";

export function GET(req: NextRequest) {
  return NextResponse.json({ required: accessRequired(), authenticated: authorized(req) }, { headers: { "Cache-Control": "no-store" } });
}
export async function POST(req: NextRequest) {
  if (!validOrigin(req)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  if (!accessRequired()) return GET(req);
  if (!password()) return NextResponse.json({ error: "Access is not configured." }, { status: 503 });
  const input = await req.json().catch(() => null);
  if (typeof input?.password !== "string" || input.password.length > 200 || !matches(input.password, password())) {
    return NextResponse.json({ error: "Incorrect access password." }, { status: 401 });
  }
  const response = NextResponse.json({ required: true, authenticated: true });
  response.cookies.set(accessCookie());
  return response;
}
