import type { AuthFn } from "eve/channels/auth";
import { eveChannel } from "eve/channels/eve";
import { authorizedRequest } from "../../lib/server/access";
import { validJobId } from "../../lib/server/media-paths";
import { PROJECT_HEADER } from "../../lib/studio/session";

/**
 * The studio chat calls the agent from the browser on the same origin, so it
 * carries LookLoop's signed access cookie (SameSite=Strict, so other sites
 * can't send it). Every request also names the studio project it works on;
 * tools read it from the caller's attributes.
 */
const studioBrowser: AuthFn<Request> = (request) => {
  const projectId = request.headers.get(PROJECT_HEADER) ?? "";
  if (!validJobId(projectId) || !authorizedRequest(request)) return null;
  return {
    authenticator: "lookloop-studio",
    principalType: "user",
    // The studio has a single shared password; every signed-in browser is the same creator.
    principalId: "studio",
    attributes: { projectId },
  };
};

export default eveChannel({ auth: [studioBrowser] });
