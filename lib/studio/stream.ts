import type { StreamChunk } from "chat";
import type { TextStreamPart, ToolSet } from "ai";

type Titles = Record<string, { running: string; done: string; failed: string }>;

const readable = (name: string) => name.replace(/_/g, " ").replace(/^./, c => c.toUpperCase());

function errorText(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Something went wrong.";
  // Never surface storage URLs or tokens in the chat.
  return message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300);
}

function summarize(toolName: string, output: unknown): string | undefined {
  if (!output || typeof output !== "object") return undefined;
  const value = output as Record<string, unknown>;
  if (toolName === "analyze_footage" && Array.isArray(value.clips)) {
    const fresh = Array.isArray(value.analyzedNow) ? value.analyzedNow.length : 0;
    return fresh ? `Logged ${fresh} clip${fresh === 1 ? "" : "s"}` : "Already analyzed";
  }
  if (toolName === "render_edit" && typeof value.durationSec === "number") {
    return `${value.durationSec.toFixed(1)} s · ${value.shots} shot${value.shots === 1 ? "" : "s"}`;
  }
  return undefined;
}

/**
 * Maps an AI SDK agent `fullStream` onto Chat SDK stream chunks so the Web
 * adapter can show the model's reasoning, each tool call as a live task with
 * progress, and the reply text. Chat SDK's own `fullStream` handling forwards
 * text only.
 */
export async function* toChatChunks<TOOLS extends ToolSet>(
  stream: AsyncIterable<TextStreamPart<TOOLS>>,
  titles: Titles = {},
): AsyncGenerator<StreamChunk> {
  const names = new Map<string, string>();
  let wroteText = false;
  let stepEnded = false;
  let wroteReasoning = false;
  let reasoningEnded = false;
  const title = (name: string, state: "running" | "done" | "failed") =>
    titles[name]?.[state] ?? `${readable(name)}${state === "failed" ? " failed" : ""}`;

  for await (const part of stream) {
    switch (part.type) {
      case "reasoning-delta":
        if (!part.text) break;
        // Summaries arrive as separate sections; keep them apart in the one block.
        if (reasoningEnded && wroteReasoning) yield { type: "reasoning", text: "\n\n" };
        reasoningEnded = false;
        wroteReasoning = true;
        yield { type: "reasoning", text: part.text };
        break;
      case "reasoning-end":
        reasoningEnded = true;
        break;
      case "text-delta":
        if (!part.text) break;
        // Separate text from different steps (e.g. before and after a tool call).
        if (stepEnded && wroteText) yield { type: "markdown_text", text: "\n\n" };
        stepEnded = false;
        wroteText = true;
        yield { type: "markdown_text", text: part.text };
        break;
      case "finish-step":
        stepEnded = true;
        break;
      case "tool-input-start":
        names.set(part.id, part.toolName);
        yield { type: "task_update", id: part.id, title: title(part.toolName, "running"), status: "pending" };
        break;
      case "tool-call":
        names.set(part.toolCallId, part.toolName);
        yield { type: "task_update", id: part.toolCallId, title: title(part.toolName, "running"), status: "in_progress" };
        break;
      case "tool-result": {
        const output = part.output as { status?: string; step?: string } | undefined;
        if (part.preliminary) {
          yield {
            type: "task_update", id: part.toolCallId, title: title(part.toolName, "running"), status: "in_progress",
            ...(typeof output?.step === "string" ? { details: output.step } : {}),
          };
        } else {
          const summary = summarize(part.toolName, part.output);
          yield {
            type: "task_update", id: part.toolCallId, title: title(part.toolName, "done"), status: "complete",
            ...(summary ? { output: summary } : {}),
          };
        }
        break;
      }
      case "tool-error":
        yield {
          type: "task_update", id: part.toolCallId, title: title(part.toolName, "failed"), status: "error",
          details: errorText(part.error),
        };
        break;
      case "error":
        throw part.error instanceof Error ? part.error : new Error(errorText(part.error));
      default:
        break;
    }
  }
}
