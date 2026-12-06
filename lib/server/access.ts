import { createHmac, timingSafeEqual } from "node:crypto";
import type { NextRequest } from "next/server";

const cookie = "lookloop-access";
const lifetime = 60 * 60 * 24;
export const password = () => process.env.LOOKLOOP_PASSWORD || "";
export const accessRequired = () => !!password() || process.env.VERCEL === "1";
function signature(expiry: number) {
  return createHmac("sha256", password())
    .update("lookloop-access:" + expiry)
    .digest("hex");
}
export function matches(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function authorized(req: NextRequest) {
  return validAccessCookie(req.cookies.get(cookie)?.value);
}
/** Same check for a plain Fetch `Request`, such as the Chat SDK web adapter receives. */
export function authorizedRequest(req: Request) {
  const value = (req.headers.get("cookie") ?? "")
    .split(";")
    .map(part => part.trim().split("="))
    .find(([name]) => name === cookie)
    ?.slice(1)
    .join("=");
  return validAccessCookie(value);
}
function validAccessCookie(value: string | undefined) {
  if (!accessRequired()) return true;
  if (!password()) return false;
  const [time, sig] = (value ?? "").split(".");
  const expiry = Number(time);
  return !!sig && Number.isSafeInteger(expiry) && expiry > Date.now() / 1000 && matches(sig, signature(expiry));
}
export function accessCookie() {
  const expiry = Math.floor(Date.now() / 1000) + lifetime;
  return {
    name: cookie,
    value: `${expiry}.${signature(expiry)}`,
    maxAge: lifetime,
    path: "/",
    httpOnly: true,
    sameSite: "strict" as const,
    secure: process.env.VERCEL === "1",
  };
}
export function validOrigin(req: Request) {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.get("host");
  } catch {
    return false;
  }
}
