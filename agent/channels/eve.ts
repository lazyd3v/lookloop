import { createHash, timingSafeEqual } from "node:crypto";
import { vercelOidc, type AuthFn } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";

const digest = (value: string) => createHash("sha256").update(value).digest();
const internalSecret: AuthFn<Request> = (request) => {
  const expected = process.env.LOOKLOOP_EVE_SECRET;
  const header = request.headers.get("authorization");
  if (!expected || expected.length < 32 || !header?.startsWith("Bearer ")) return null;
  if (!timingSafeEqual(digest(header.slice(7)), digest(expected))) return null;
  return {
    authenticator: "lookloop-internal",
    attributes: {},
    principalId: "lookloop-pipeline",
    principalType: "service",
  };
};

export default eveChannel({ auth: [internalSecret, vercelOidc()] });
