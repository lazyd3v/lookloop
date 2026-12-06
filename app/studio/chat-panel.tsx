"use client";

import type { EveMessage, EveMessagePart, EveToolPart } from "eve/react";
import { useEveAgent } from "eve/react";
import { activeTurn, openInteractions } from "eve/events";
import { Button } from "@ui-sdk/react/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { FileInput, FileInputDropzone, FileInputTrigger } from "@ui-sdk/react/file-input";
import { Progress, ProgressIndicator, ProgressTrack, ProgressValue } from "@ui-sdk/react/progress";
import { Textarea } from "@ui-sdk/react/textarea";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { MAX_CLIPS_PER_MESSAGE } from "@/lib/server/media-paths";
import { parseProgress } from "@/lib/studio/progress-label";
import type { MusicCandidate } from "@/lib/studio/project";
import { PROJECT_HEADER } from "@/lib/studio/session";
import { Icon } from "./icons";
import { Markdown } from "./markdown";
import styles from "./chat-panel.module.css";
import { MusicPicker, QuestionCard, type Interaction } from "./music-picker";
import { formatBytes, readJson, rejectFile, uploadClip, type ClipRef } from "./upload";

const CLIP_TYPES = [".mp4", ".mov", "video/mp4", "video/quicktime"];
const NO_FILES: File[] = [];

type Attachment = {
  key: string;
  file: File;
  status: "uploading" | "ready" | "failed";
  percent: number | null;
  clip?: ClipRef;
  error?: string;
};

const SUGGESTIONS = [
  "Cut a 15-second trailer: kinetic titles, open on the strongest shot.",
  "Make a calm 20-second reel with longer takes and no text.",
  "What’s usable in this footage?",
];

/** Activity titles for the studio's tools; the tool's live label shows under it. */
const TOOL_TITLES: Record<string, { running: string; done: string; failed: string }> = {
  analyze_footage: { running: "Analyzing footage", done: "Analyzed footage", failed: "Footage analysis failed" },
  render_edit: { running: "Rendering the edit", done: "Rendered the edit", failed: "Render failed" },
  find_music: { running: "Looking for music", done: "Looked for music", failed: "Music search failed" },
  offer_music: { running: "Waiting for your pick", done: "Soundtrack picked", failed: "Soundtrack failed" },
};

// The chat names attached clips in a final line, so the agent reads them and the UI can show chips.
const ATTACHED = /\n*\[Attached \d+ clips?: (.+)\]$/;
function attachmentLine(names: string[]) {
  return `[Attached ${names.length} clip${names.length === 1 ? "" : "s"}: ${names.map(name => JSON.stringify(name)).join(", ")}]`;
}
function splitAttachments(text: string): { text: string; names: string[] } {
  const match = ATTACHED.exec(text);
  if (!match) return { text, names: [] };
  let names: string[] = [];
  try {
    names = JSON.parse(`[${match[1]}]`);
  } catch {
    /* Show the raw text instead. */
  }
  return names.length ? { text: text.slice(0, match.index), names } : { text, names: [] };
}

// The browser keeps only the eve session id per project; the conversation itself
// lives on the server and replays on load.
const sessionKey = (projectId: string) => `lookloop-eve-session-${projectId}`;
function savedSessionId(projectId: string) {
  try {
    return localStorage.getItem(sessionKey(projectId)) ?? undefined;
  } catch {
    return undefined;
  }
}

function Reasoning({ text, active }: { text: string; active: boolean }) {
  const [open, setOpen] = useState(false);
  const hasText = text.trim().length > 0;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger className={styles.reasoningToggle}>
        <span className={active ? styles.shimmer : undefined}>{active ? "Thinking" : "Thought process"}</span>
        <span className={styles.chevron}>
          <Icon name="chevron" size={14} />
        </span>
      </CollapsibleTrigger>
      {active && !open && hasText && (
        <div className={`${styles.reasoningText} ${styles.peek}`} aria-hidden="true">
          <Markdown text={text} />
        </div>
      )}
      <CollapsiblePanel className={styles.reasoningText}>{hasText && <Markdown text={text} />}</CollapsiblePanel>
    </Collapsible>
  );
}

function Bar({ value, label, showValue }: { value: number | null; label: string; showValue?: boolean }) {
  return (
    <Progress className={styles.bar} value={value} aria-label={label}>
      <ProgressTrack className={styles.barTrack}>
        <ProgressIndicator className={styles.barFill} />
      </ProgressTrack>
      {showValue && <ProgressValue className={styles.barValue} />}
    </Progress>
  );
}

function Task({ part }: { part: EveToolPart }) {
  const running =
    part.state === "streaming" ||
    part.state === "requested" ||
    part.state === "running" ||
    part.state === "approval" ||
    part.state === "blocked";
  const failed = part.state === "failed" || part.state === "rejected" || part.state === "cancelled";
  const titles = TOOL_TITLES[part.name];
  const title = titles ? (running ? titles.running : failed ? titles.failed : titles.done) : part.label;
  const detail = failed
    ? part.state === "cancelled"
      ? "Stopped"
      : part.error?.message?.replace(/https?:\/\/\S+/gi, "[url]")
    : part.label !== title
      ? part.label
      : undefined;
  const { step, percent } = running && detail ? parseProgress(detail) : { step: detail, percent: undefined };
  return (
    <div className={running ? styles.task : `${styles.task} ${failed ? styles.taskError : styles.taskComplete}`} role="status">
      <span className={styles.taskIcon}>
        {running ? <span className="spinner" /> : <Icon name={failed ? "alert" : "check"} size={15} />}
      </span>
      <div className={styles.taskBody}>
        <span className={running ? styles.shimmer : undefined}>{title}</span>
        {step && <small>{step}</small>}
        {percent !== undefined && <Bar value={percent} label={title} showValue />}
      </div>
    </div>
  );
}

function ClipChips({ names }: { names: string[] }) {
  return (
    <ul className={styles.chips} aria-label="Attached clips">
      {names.map((name, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list parsed from the message text; names can repeat.
        <li key={index} className={styles.chip}>
          <Icon name="film" size={15} />
          <span title={name}>{name}</span>
        </li>
      ))}
    </ul>
  );
}

/** What a message needs to show and answer the agent's questions. */
type Asking = {
  projectId: string;
  candidates: Record<string, MusicCandidate>;
  disabled: boolean;
  answer: (interactionId: string, optionId: string) => Promise<void>;
};

function PartView({ part, live, asking }: { part: EveMessagePart; live: boolean; asking: Asking }) {
  const answer = (interaction: Interaction) => (optionId: string) => asking.answer(interaction.interactionId, optionId);
  switch (part.type) {
    case "reasoning":
      return <Reasoning text={part.text} active={live && part.state === "streaming"} />;
    case "text":
      return part.text.trim() ? <Markdown text={part.text} /> : null;
    case "tool": {
      if (part.hidden || part.kind === "control") return null;
      const interaction = part.interaction;
      if (part.name === "offer_music" && interaction?.request.kind === "question") {
        return (
          <MusicPicker
            interaction={interaction}
            candidates={asking.candidates}
            projectId={asking.projectId}
            disabled={asking.disabled}
            onAnswer={answer(interaction)}
          />
        );
      }
      return (
        <>
          <Task part={part} />
          {interaction && interaction.request.kind !== "sign-in" && (
            <QuestionCard interaction={interaction} disabled={asking.disabled} onAnswer={answer(interaction)} />
          )}
        </>
      );
    }
    case "interaction":
      return part.request.kind === "sign-in" ? (
        <p className="muted">The editor is waiting for a sign-in this chat can’t show yet. Send a new message to continue.</p>
      ) : (
        <QuestionCard interaction={part} disabled={asking.disabled} onAnswer={answer(part)} />
      );
    default:
      return null;
  }
}

function MessageView({ message, live, asking }: { message: EveMessage; live: boolean; asking: Asking }) {
  if (message.role === "user") {
    const raw = message.parts.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
    const { text, names } = splitAttachments(raw);
    return (
      <div className={styles.msgUser}>
        {names.length > 0 && <ClipChips names={names} />}
        {text && <p>{text}</p>}
      </div>
    );
  }
  return (
    <div className={styles.msgAssistant}>
      {message.parts.map((part, index) => (
        <PartView key={("id" in part && part.id) || ("callId" in part && part.callId) || index} part={part} live={live} asking={asking} />
      ))}
    </div>
  );
}

/** Whether the latest assistant output already shows what's happening. */
function showsProgress(messages: readonly EveMessage[]) {
  const last = messages.at(-1);
  if (last?.role !== "assistant") return false;
  const tail = last.parts.at(-1);
  if (!tail) return false;
  if (tail.type === "tool") return tail.state !== "completed";
  return (tail.type === "reasoning" || tail.type === "text") && tail.state === "streaming";
}

export function ChatPanel({
  projectId,
  title,
  musicCandidates,
  onActivity,
  onNewProject,
}: {
  projectId: string;
  title?: string;
  musicCandidates: Record<string, MusicCandidate>;
  onActivity: () => void;
  onNewProject: () => void;
}) {
  const [savedSession] = useState(() => savedSessionId(projectId));
  const agent = useEveAgent({
    headers: { [PROJECT_HEADER]: projectId },
    ...(savedSession ? { initialSession: { sessionId: savedSession, streamIndex: 0 }, resume: true } : {}),
    onSessionChange: session => {
      if (!session) return;
      try {
        localStorage.setItem(sessionKey(projectId), session.sessionId);
      } catch {
        /* Storage blocked. */
      }
    },
    onEvent: event => {
      // Refresh the preview when a render or analysis lands, and the offered
      // tracks (saved just before the question opens) when music is offered.
      if (event.type === "call.settled" || event.type === "turn.settled" || event.type === "interaction.opened") onActivity();
    },
  });
  const [input, setInput] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const uploads = useRef(new Map<string, AbortController>());

  const { messages } = agent;
  const resuming = agent.status === "resuming";
  const working = activeTurn(agent.view) !== undefined || agent.status === "busy";
  // A turn paused on a question still accepts a typed message: it answers the question.
  const awaitingAnswer = openInteractions(agent.view).some(item => item.request.kind !== "sign-in" && item.answer === undefined);
  const busy = (working && !awaitingAnswer) || sending;
  const uploading = attachments.some(a => a.status === "uploading");
  const ready = attachments.filter(a => a.status === "ready" && a.clip);
  const canSend = !busy && !resuming && !uploading && (input.trim().length > 0 || ready.length > 0);
  const firstPrompt = messages
    .find(m => m.role === "user")
    ?.parts.flatMap(p => (p.type === "text" ? [splitAttachments(p.text).text] : []))
    .join(" ")
    .trim();
  const heading = title ?? (firstPrompt ? firstPrompt.slice(0, 80) : "New edit");

  // biome-ignore lint/correctness/useExhaustiveDependencies: messages and busy are triggers: keep the view pinned to the bottom as they change.
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  useEffect(
    () => () => {
      for (const controller of uploads.current.values()) controller.abort();
    },
    [],
  );

  function addFiles(files: File[]) {
    const problems: string[] = [];
    const room = MAX_CLIPS_PER_MESSAGE - attachments.filter(a => a.status !== "failed").length;
    const accepted = files.filter(file => {
      const problem = rejectFile(file);
      if (problem) problems.push(problem);
      return !problem;
    });
    if (accepted.length > room) problems.push(`Attach up to ${MAX_CLIPS_PER_MESSAGE} clips per message.`);
    setNotice(problems[0] ?? "");
    for (const file of accepted.slice(0, Math.max(0, room))) {
      const key = crypto.randomUUID();
      const controller = new AbortController();
      uploads.current.set(key, controller);
      setAttachments(list => [...list, { key, file, status: "uploading", percent: 0 }]);
      const update = (patch: Partial<Attachment>) => setAttachments(list => list.map(a => (a.key === key ? { ...a, ...patch } : a)));
      uploadClip(file, percent => update({ percent }), controller.signal)
        .then(clip => update({ status: "ready", clip, percent: 100 }))
        .catch(err => {
          if (!controller.signal.aborted) update({ status: "failed", error: err instanceof Error ? err.message : "Upload failed." });
        })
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
    const clips = ready.flatMap(a => (a.clip ? [a.clip] : []));
    setSending(true);
    setNotice("");
    pinned.current = true;
    try {
      let names: string[] = [];
      let problems: string[] = [];
      if (clips.length) {
        // Attach first, so the agent's tools see the clips when the turn starts.
        const result = (await readJson(
          await fetch(`/api/projects/${projectId}/clips`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ clips }),
          }),
        )) as { added: { name: string }[]; problems: string[] };
        names = result.added.map(clip => clip.name);
        problems = result.problems;
        onActivity();
      }
      const message = [
        text || (names.length ? "Here are my clips." : ""),
        problems.length ? `[Note: ${problems.join(" ")}]` : "",
        names.length ? attachmentLine(names) : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      if (!message) return;
      setInput("");
      setAttachments([]);
      await agent.send(message);
      textarea.current?.focus();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Couldn’t send that. Try again.");
    } finally {
      setSending(false);
    }
  }

  const asking: Asking = {
    projectId,
    candidates: musicCandidates,
    disabled: resuming,
    answer: async (interactionId, optionId) => {
      setNotice("");
      try {
        await agent.respond([{ interactionId, optionId }]);
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Couldn’t send your answer. Try again.");
      }
    },
  };
  const lastIndex = messages.length - 1;
  const errorText = agent.error
    ? /401|unauthori/i.test(agent.error.message)
      ? "Your session expired. Reload the page and unlock the studio."
      : "The editor couldn’t finish that. Check your connection and send again."
    : null;

  // The file input never keeps files: each pick, drop or paste becomes an upload.
  return (
    <FileInput
      multiple
      accept={CLIP_TYPES}
      value={NO_FILES}
      onValueChange={(_, details) => addFiles(details.added)}
      onReject={rejected =>
        setNotice((rejected[0] && rejectFile(rejected[0].file)) || `Attach up to ${MAX_CLIPS_PER_MESSAGE} clips per message.`)
      }
      render={<section />}
      className={styles.chat}
      aria-label="Chat with the editor"
    >
      <header className={styles.chatHead}>
        <h1 title={heading}>{heading}</h1>
        <Button className="icon-button" onClick={onNewProject} title="New project" aria-label="New project">
          <Icon name="plus" />
        </Button>
      </header>

      <div
        className={styles.chatScroll}
        ref={scroller}
        onScroll={event => {
          const el = event.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {messages.length === 0 && !resuming ? (
          <div className={styles.chatEmpty}>
            <span className={styles.emptyMark}>
              <Icon name="spark" size={20} />
            </span>
            <h2>What are we making?</h2>
            <p>
              Attach your clips and describe the edit. I’ll watch the footage, pick the moments, and render a vertical cut you can preview
              on the left.
            </p>
            <div className={styles.suggestions}>
              {SUGGESTIONS.map(text => (
                <Button
                  key={text}
                  onClick={() => {
                    setInput(text);
                    textarea.current?.focus();
                  }}
                >
                  {text}
                </Button>
              ))}
            </div>
          </div>
        ) : (
          <div className={styles.messages} aria-live="polite">
            {messages.map((message, index) => (
              <MessageView key={message.id} message={message} live={working && index === lastIndex} asking={asking} />
            ))}
            {resuming && <div className={`${styles.activity} ${styles.shimmer}`}>Loading the conversation</div>}
            {busy && !resuming && !awaitingAnswer && !showsProgress(messages) && (
              <div className={`${styles.activity} ${styles.shimmer}`}>Thinking</div>
            )}
            {errorText && (
              <p className={styles.chatError} role="alert">
                {errorText}
              </p>
            )}
          </div>
        )}
      </div>

      <form className={styles.composer} onSubmit={submit}>
        {attachments.length > 0 && (
          <ul className={styles.pending} aria-label="Clips to send">
            {attachments.map(a => (
              <li key={a.key} className={a.status === "failed" ? `${styles.pendingClip} ${styles.failed}` : styles.pendingClip}>
                <Icon name="film" size={15} />
                <div>
                  <span title={a.file.name}>{a.file.name}</span>
                  <small>
                    {a.status === "uploading"
                      ? a.percent === null
                        ? "Uploading…"
                        : `Uploading ${Math.round(a.percent)}%`
                      : a.status === "failed"
                        ? a.error
                        : formatBytes(a.file.size)}
                  </small>
                  {a.status === "uploading" && (
                    <Bar value={a.percent === null ? null : Math.round(a.percent)} label={`Uploading ${a.file.name}`} />
                  )}
                </div>
                <Button className="icon-button small" onClick={() => removeAttachment(a.key)} aria-label={`Remove ${a.file.name}`}>
                  <Icon name="close" size={14} />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {notice && (
          <p className={styles.composerNotice} role="status">
            {notice}
          </p>
        )}
        <Textarea
          ref={textarea}
          rows={2}
          autoResize
          value={input}
          onValueChange={setInput}
          submitShortcut="enter"
          placeholder={messages.length ? "Say what to change…" : "Describe the edit, then attach your clips…"}
          aria-label="Message"
        />
        <div className={styles.composerBar}>
          <FileInputTrigger className="icon-button" aria-label="Attach clips" title="Attach MP4 or MOV clips">
            <Icon name="attach" />
          </FileInputTrigger>
          <span className={styles.composerHint}>
            {uploading ? "Uploading clips…" : awaitingAnswer ? "Pick above, or type an answer" : busy ? "Working…" : "MP4 or MOV clips"}
          </span>
          {working && !awaitingAnswer ? (
            <Button className={styles.sendButton} onClick={() => agent.cancel()} aria-label="Stop">
              <Icon name="stop" />
            </Button>
          ) : (
            <Button type="submit" className={styles.sendButton} disabled={!canSend} aria-label="Send">
              <Icon name="send" />
            </Button>
          )}
        </div>
      </form>
      <FileInputDropzone target="document" pasteTarget={() => textarea.current} className={styles.dropOverlay}>
        <Icon name="attach" size={22} /> Drop clips to attach
      </FileInputDropzone>
    </FileInput>
  );
}
