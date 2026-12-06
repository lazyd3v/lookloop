import { otel } from "eve/instrumentation/otel";

/**
 * Record conversation content (messages, model replies, tool arguments and
 * results) in every environment. eve's default keeps only metadata for
 * signed-in sessions outside development, which left Agent Runs traces with no
 * conversation. LookLoop is a private studio whose traces stay in its own Vercel
 * team, so content is what makes them useful.
 *
 * Side effect: with content recorded, eve keeps Workflow's default run-data
 * retention instead of deleting a session's stored payloads when it ends.
 */
export default otel({
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true }),
});
