import { validJobId } from "../server/media-paths";

/** Header LookLoop's server sets on every call to the agent, naming the studio project. */
export const PROJECT_HEADER = "x-lookloop-project";

type Caller = { attributes?: Readonly<Record<string, unknown>> } | null | undefined;

/**
 * The studio project a turn works on. The channel auth copies it from the
 * trusted server request; a session stays bound to the project it started with.
 */
export function projectIdOf(auth: { current?: Caller; initiator?: Caller }): string {
  const current = auth.current?.attributes?.projectId;
  const initiator = auth.initiator?.attributes?.projectId;
  if (typeof current !== "string" || !validJobId(current) || (initiator !== undefined && initiator !== current)) {
    throw new Error("This conversation is not linked to a studio project. Ask the creator to reload the page.");
  }
  return current;
}
