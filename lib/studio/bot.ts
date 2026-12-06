import { createWebAdapter, type WebMessage } from "@chat-adapter/web";
import { createMemoryState } from "@chat-adapter/state-memory";
import { createRedisState } from "@chat-adapter/state-redis";
import type { ModelMessage } from "ai";
import { Chat, type Message, type Thread } from "chat";
import { authorizedRequest, validOrigin } from "../server/access";
import { validJobId } from "../server/media-paths";
import { createStudioAgent } from "./agent";
import { attachClips, emptyProject, loadProject, saveProject } from "./project";
import { toChatChunks } from "./stream";
import { toolTitles } from "./tools";

/** The user message part the browser sends with newly uploaded clips. */
export const CLIPS_PART = "data-clips";
const HISTORY_LIMIT = 40;

const web = createWebAdapter({
  userName: "lookloop",
  // The studio has a single shared password; every signed-in browser is the same creator.
  getUser: (request) => authorizedRequest(request) && validOrigin(request) ? { id: "studio", name: "Creator" } : null,
});

export const bot = new Chat({
  userName: "lookloop",
  adapters: { web },
  // Thread history lives in the state adapter. Use Redis in production so it
  // survives across function instances; memory is fine for local development.
  state: process.env.REDIS_URL ? createRedisState({ url: process.env.REDIS_URL }) : createMemoryState(),
  logger: "warn",
});

function attachedNames(message: Message): string[] {
  const raw = message.raw as WebMessage | undefined;
  const part = raw?.parts?.find(p => p.type === CLIPS_PART);
  const data = Array.isArray(part?.data) ? part.data : [];
  return data.flatMap(item => typeof item?.name === "string" ? [item.name.slice(0, 150)] : []);
}

function asModelText(message: Message) {
  const text = message.text?.trim() ?? "";
  if (message.author.isMe) return text;
  const names = attachedNames(message);
  const attachment = names.length ? `[Attached ${names.length} clip${names.length === 1 ? "" : "s"}: ${names.map(n => JSON.stringify(n)).join(", ")}]` : "";
  return [text, attachment].filter(Boolean).join("\n\n");
}

/** Rebuilds the conversation from Chat SDK's persisted thread history. */
async function conversation(thread: Thread, current: Message): Promise<ModelMessage[]> {
  const messages: Message[] = [];
  try {
    for await (const message of thread.allMessages) messages.push(message);
  } catch { /* History unavailable: answer from the current message alone. */ }
  if (!messages.some(m => m.id === current.id)) messages.push(current);
  const turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of messages.slice(-HISTORY_LIMIT)) {
    const content = asModelText(message);
    if (!content) continue;
    const role = message.author.isMe ? "assistant" : "user";
    const last = turns.at(-1);
    if (last?.role === role) last.content += `\n\n${content}`;
    else turns.push({ role, content });
  }
  while (turns[0]?.role === "assistant") turns.shift();
  return turns;
}

bot.onDirectMessage(async (thread, message) => {
  const { conversationId: projectId } = web.decodeThreadId(thread.id);
  if (!validJobId(projectId)) {
    await thread.post("This conversation has an invalid project id. Start a new project.");
    return;
  }
  try {
    let project = await loadProject(projectId);
    const raw = message.raw as WebMessage | undefined;
    const incoming = raw?.parts?.find(part => part.type === CLIPS_PART)?.data;
    const notes: string[] = [];
    if (incoming !== undefined) {
      project ??= emptyProject(projectId);
      const { problems } = await attachClips(project, incoming);
      notes.push(...problems);
      await saveProject(project);
    }
    const messages = await conversation(thread, message);
    if (notes.length) {
      messages.push({ role: "user", content: `[System note about the attachments: ${notes.join(" ")}]` });
    }
    if (!messages.length) messages.push({ role: "user", content: "Hello" });
    const agent = createStudioAgent(projectId, project);
    const result = await agent.stream({ messages, abortSignal: thread.signal });
    await thread.post(toChatChunks(result.fullStream, toolTitles));
  } catch (error) {
    if (thread.signal.aborted) return;
    console.error("LookLoop chat turn failed", error instanceof Error ? `${error.name}: ${error.message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300)}` : "Error");
    await thread.post("Sorry — something went wrong on my side before I could finish. Your clips and earlier renders are saved; try sending that again.")
      .catch(() => undefined);
  }
});
