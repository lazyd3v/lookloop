"use client";

import { useChat, type WebUIMessage } from "@chat-adapter/web/react";
import type { UIMessage } from "ai";
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent, type KeyboardEvent } from "react";
import { Icon } from "./icons";
import { Markdown } from "./markdown";
import { MAX_CLIPS_PER_MESSAGE } from "@/lib/server/media-paths";
import { formatBytes, rejectFile, uploadClip, type ClipRef } from "./upload";

type TaskData = { title: string; status: "pending" | "in_progress" | "complete" | "error"; details?: string; output?: string };
export type StudioMessage = UIMessage<unknown, { task: TaskData; plan: { title: string }; clips: ClipRef[] }>;
type Attachment = { key: string; file: File; status: "uploading" | "ready" | "failed"; percent: number | null; clip?: ClipRef; error?: string };

const MAX_CLIPS = MAX_CLIPS_PER_MESSAGE;
const SUGGESTIONS = [
  "Cut a 15-second trailer: kinetic titles, open on the strongest shot.",
  "Make a calm 20-second reel with longer takes and no text.",
  "What’s usable in this footage?",
];

const storageKey = (projectId: string) => `lookloop-chat-${projectId}`;
export function savedMessages(projectId: string): StudioMessage[] {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey(projectId)) || "[]");
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

function Reasoning({ text, active }: { text: string; active: boolean }) {
  const [open, setOpen] = useState(false);
  return <div className="reasoning">
    <button type="button" className="reasoning-toggle" onClick={() => setOpen(value => !value)} aria-expanded={open}>
      <span className={active ? "shimmer" : undefined}>{active ? "Thinking" : "Thought process"}</span>
      <span className={"chevron" + (open ? " open" : "")}><Icon name="chevron" size={14} /></span>
    </button>
    {(open || active) && text.trim() && <div className={"reasoning-text" + (active && !open ? " peek" : "")}><Markdown text={text} /></div>}
  </div>;
}

function Task({ data }: { data: TaskData }) {
  const running = data.status === "pending" || data.status === "in_progress";
  return <div className={`task task-${data.status}`} role="status">
    <span className="task-icon">{running ? <span className="spinner" /> : <Icon name={data.status === "error" ? "alert" : "check"} size={15} />}</span>
    <div className="task-body">
      <span className={running ? "shimmer" : undefined}>{data.title}</span>
      {(data.details || data.output) && <small>{running ? data.details : data.output ?? data.details}</small>}
    </div>
  </div>;
}

function ClipChips({ clips }: { clips: ClipRef[] }) {
  return <ul className="chips" aria-label="Attached clips">{clips.map(clip =>
    <li key={clip.id} className="chip"><Icon name="film" size={15} /><span title={clip.name}>{clip.name}</span><small>{formatBytes(clip.size)}</small></li>)}
  </ul>;
}

function MessageView({ message, live }: { message: StudioMessage; live: boolean }) {
  if (message.role === "user") {
    const text = message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    const clips = message.parts.flatMap(part => part.type === "data-clips" ? part.data : []);
    return <div className="msg msg-user">
      {clips.length > 0 && <ClipChips clips={clips} />}
      {text && <p>{text}</p>}
    </div>;
  }
  const lastIndex = message.parts.length - 1;
  return <div className="msg msg-assistant">
    {message.parts.map((part, index) => {
      const key = ("id" in part && typeof part.id === "string" ? part.id : "") + index;
      if (part.type === "reasoning") return <Reasoning key={key} text={part.text} active={live && index === lastIndex} />;
      if (part.type === "data-task") return <Task key={key} data={part.data} />;
      if (part.type === "text") return part.text.trim() ? <Markdown key={key} text={part.text} /> : null;
      return null;
    })}
  </div>;
}

/** What the agent is doing right now, for the status line under the conversation. */
function currentActivity(messages: StudioMessage[], status: string) {
  if (status === "submitted") return "Thinking";
  if (status !== "streaming") return null;
  const last = messages.at(-1);
  if (!last || last.role !== "assistant") return "Thinking";
  const tail = last.parts.at(-1);
  if (tail?.type === "data-task" && (tail.data.status === "in_progress" || tail.data.status === "pending")) return null; // The task row shows it.
  if (tail?.type === "reasoning") return null;
  if (tail?.type === "text") return null;
  return "Working";
}

export function ChatPanel({ projectId, title, onActivity, onNewProject }: {
  projectId: string;
  title: string;
  onActivity: () => void;
  onNewProject: () => void;
}) {
  const [initial] = useState(() => savedMessages(projectId));
  const { messages, sendMessage, status, stop, error, clearError } = useChat<StudioMessage>({
    threadId: projectId,
    messages: initial,
    experimental_throttle: 50,
    onData: (part) => {
      if (part.type === "data-task" && (part.data as TaskData).status === "complete") onActivity();
    },
    onFinish: () => onActivity(),
  });
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [notice, setNotice] = useState("");
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const uploads = useRef(new Map<string, AbortController>());

  const busy = status === "submitted" || status === "streaming";
  const uploading = attachments.some(a => a.status === "uploading");
  const ready = attachments.filter(a => a.status === "ready" && a.clip);
  const canSend = !busy && !uploading && (input.trim().length > 0 || ready.length > 0);
  const activity = currentActivity(messages, status);

  // Keep a copy in this browser so a reload restores the conversation.
  useEffect(() => {
    if (busy) return;
    try { localStorage.setItem(storageKey(projectId), JSON.stringify(messages.slice(-200))); } catch { /* Storage full or blocked. */ }
  }, [messages, busy, projectId]);

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages, status]);

  useEffect(() => () => { for (const controller of uploads.current.values()) controller.abort(); }, []);

  function addFiles(files: File[]) {
    const problems: string[] = [];
    const room = MAX_CLIPS - attachments.filter(a => a.status !== "failed").length;
    const accepted = files.filter(file => {
      const problem = rejectFile(file);
      if (problem) problems.push(problem);
      return !problem;
    });
    if (accepted.length > room) problems.push(`Attach up to ${MAX_CLIPS} clips per message.`);
    setNotice(problems[0] ?? "");
    for (const file of accepted.slice(0, Math.max(0, room))) {
      const key = crypto.randomUUID();
      const controller = new AbortController();
      uploads.current.set(key, controller);
      setAttachments(list => [...list, { key, file, status: "uploading", percent: 0 }]);
      const update = (patch: Partial<Attachment>) => setAttachments(list => list.map(a => a.key === key ? { ...a, ...patch } : a));
      uploadClip(file, percent => update({ percent }), controller.signal)
        .then(clip => update({ status: "ready", clip, percent: 100 }))
        .catch(err => { if (!controller.signal.aborted) update({ status: "failed", error: err instanceof Error ? err.message : "Upload failed." }); })
        .finally(() => uploads.current.delete(key));
    }
  }

  function removeAttachment(key: string) {
    uploads.current.get(key)?.abort();
    setAttachments(list => list.filter(a => a.key !== key));
  }

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSend) return;
    const text = input.trim();
    const clips = ready.map(a => a.clip!);
    const parts: StudioMessage["parts"] = [];
    if (text) parts.push({ type: "text", text });
    if (clips.length) parts.push({ type: "data-clips", data: clips });
    setInput("");
    setAttachments([]);
    setNotice("");
    clearError();
    pinned.current = true;
    await sendMessage({ parts });
    textarea.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void submit();
    }
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    setDragging(false);
    addFiles(Array.from(event.dataTransfer.files));
  }

  function picked(event: ChangeEvent<HTMLInputElement>) {
    addFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  }

  return <section className={"chat" + (dragging ? " dragging" : "")} aria-label="Chat with the editor"
    onDragOver={event => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
    onDrop={onDrop}>
    <header className="chat-head">
      <h1 title={title}>{title}</h1>
      <button type="button" className="icon-button" onClick={onNewProject} title="New project" aria-label="New project"><Icon name="plus" /></button>
    </header>

    <div className="chat-scroll" ref={scroller} onScroll={event => {
      const el = event.currentTarget;
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }}>
      {messages.length === 0 ? <div className="chat-empty">
        <span className="empty-mark"><Icon name="spark" size={20} /></span>
        <h2>What are we making?</h2>
        <p>Attach your clips and describe the edit. I’ll watch the footage, pick the moments, and render a vertical cut you can preview on the left.</p>
        <div className="suggestions">{SUGGESTIONS.map(text =>
          <button type="button" key={text} onClick={() => { setInput(text); textarea.current?.focus(); }}>{text}</button>)}
        </div>
      </div> : <div className="messages" aria-live="polite">
        {messages.map((message, index) =>
          <MessageView key={message.id} message={message} live={busy && index === messages.length - 1} />)}
        {activity && <div className="activity shimmer">{activity}</div>}
        {error && <p className="chat-error" role="alert">{error.message.includes("401") ? "Your session expired. Reload the page and unlock the studio." : "The editor couldn’t reply. Check your connection and send again."}</p>}
      </div>}
    </div>

    <form className="composer" onSubmit={submit}>
      {attachments.length > 0 && <ul className="pending" aria-label="Clips to send">{attachments.map(a =>
        <li key={a.key} className={`pending-clip ${a.status}`}>
          <Icon name="film" size={15} />
          <div><span title={a.file.name}>{a.file.name}</span>
            <small>{a.status === "uploading" ? (a.percent === null ? "Uploading…" : `Uploading ${Math.round(a.percent)}%`) : a.status === "failed" ? a.error : formatBytes(a.file.size)}</small>
            {a.status === "uploading" && <progress max={100} value={a.percent ?? undefined} aria-label={`Uploading ${a.file.name}`} />}
          </div>
          <button type="button" className="icon-button small" onClick={() => removeAttachment(a.key)} aria-label={`Remove ${a.file.name}`}><Icon name="close" size={14} /></button>
        </li>)}
      </ul>}
      {notice && <p className="composer-notice" role="status">{notice}</p>}
      <textarea ref={textarea} rows={2} value={input} onChange={event => setInput(event.target.value)} onKeyDown={onKeyDown}
        placeholder={messages.length ? "Say what to change…" : "Describe the edit, then attach your clips…"} aria-label="Message" />
      <div className="composer-bar">
        <input ref={fileInput} type="file" accept=".mp4,.mov,video/mp4,video/quicktime" multiple hidden onChange={picked} />
        <button type="button" className="icon-button" onClick={() => fileInput.current?.click()} aria-label="Attach clips" title="Attach MP4 or MOV clips"><Icon name="attach" /></button>
        <span className="composer-hint">{uploading ? "Uploading clips…" : busy ? "Working…" : "MP4 or MOV · up to 6 clips"}</span>
        {busy
          ? <button type="button" className="send-button" onClick={() => void stop()} aria-label="Stop"><Icon name="stop" /></button>
          : <button type="submit" className="send-button" disabled={!canSend} aria-label="Send"><Icon name="send" /></button>}
      </div>
    </form>
    {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="attach" size={22} /> Drop clips to attach</div>}
  </section>;
}

export type { WebUIMessage };
