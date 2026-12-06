"use client";

import { Button } from "@ui-sdk/react/button";
import { Toggle } from "@ui-sdk/react/toggle";
import type { EveToolPart } from "eve/react";
import { useEffect, useRef, useState } from "react";
import type { MusicCandidate } from "@/lib/studio/project";
import { Icon } from "./icons";
import styles from "./music-picker.module.css";

export type Interaction = NonNullable<EveToolPart["interaction"]>;
type HlsPlayer = { destroy: () => void };

/**
 * One shared preview player: Safari plays HLS natively, other browsers use
 * hls.js, loaded on first play. Preview links come from the server, which
 * fetches them from Epidemic Sound only when a preview is first played.
 */
function usePreview(projectId: string) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const hls = useRef<HlsPlayer | null>(null);
  const [playing, setPlaying] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState("");

  function stop() {
    hls.current?.destroy();
    hls.current = null;
    audio.current?.pause();
    audio.current?.removeAttribute("src");
    setPlaying(null);
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: stops playback on unmount only; stop is recreated every render.
  useEffect(() => stop, []);

  async function toggle(trackId: string) {
    if (playing === trackId) return stop();
    stop();
    setError("");
    setLoading(trackId);
    try {
      const response = await fetch(`/api/projects/${projectId}/music/${trackId}/preview`, { cache: "no-store" });
      const body = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error ?? "The preview is unavailable.");
      if (!audio.current) audio.current = new Audio();
      const element = audio.current;
      element.onended = () => setPlaying(null);
      if (element.canPlayType("application/vnd.apple.mpegurl")) {
        element.src = body.url;
      } else {
        const { default: Hls } = await import("hls.js");
        if (!Hls.isSupported()) throw new Error("This browser can't play previews.");
        const player = new Hls();
        player.loadSource(body.url);
        player.attachMedia(element);
        hls.current = player;
      }
      await element.play();
      setPlaying(trackId);
    } catch (cause) {
      stop();
      setError(cause instanceof Error ? cause.message : "The preview is unavailable.");
    } finally {
      setLoading(null);
    }
  }
  return { playing, loading, error, toggle, stop };
}

/** The soundtrack question from `offer_music`: three tracks with previews, or no music. */
export function MusicPicker({
  interaction,
  candidates,
  projectId,
  disabled,
  onAnswer,
}: {
  interaction: Interaction;
  candidates: Record<string, MusicCandidate>;
  projectId: string;
  disabled: boolean;
  onAnswer: (optionId: string) => Promise<void>;
}) {
  const preview = usePreview(projectId);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const options = interaction.request.options ?? [];
  const tracks = options.filter(option => option.id !== "none");
  const open = interaction.status === "open";
  const picked = interaction.answer?.optionId;
  const waiting = open && picked !== undefined;

  async function choose(optionId: string) {
    preview.stop();
    setSubmitting(optionId);
    try {
      await onAnswer(optionId);
    } finally {
      setSubmitting(null);
    }
  }

  if (!open) {
    const track = picked ? candidates[picked] : undefined;
    const text =
      interaction.outcome === "accepted"
        ? picked === "none"
          ? "No music"
          : track
            ? `${track.title} — ${track.artist}`
            : picked
              ? (options.find(o => o.id === picked)?.label ?? "Soundtrack chosen")
              : "Answered in chat"
        : "No soundtrack picked";
    return (
      <div className={styles.musicSummary}>
        <Icon name="music" size={15} />
        <span>
          Soundtrack: <strong>{text}</strong>
        </span>
      </div>
    );
  }

  return (
    <section className={styles.musicPicker} aria-label="Pick a soundtrack">
      <header>
        <strong>{interaction.request.title ?? "Pick a soundtrack"}</strong>
        <p>{interaction.request.prompt}</p>
      </header>
      <ul>
        {tracks.map(option => {
          const track = candidates[option.id];
          const isPlaying = preview.playing === option.id;
          const isLoading = preview.loading === option.id;
          return (
            <li key={option.id} className={picked === option.id ? `${styles.musicOption} ${styles.picked}` : styles.musicOption}>
              <Toggle
                className={styles.musicPlay}
                pressed={isPlaying}
                onPressedChange={() => void preview.toggle(option.id)}
                aria-label={`Preview ${option.label}`}
                disabled={!track}
              >
                {track?.coverUrl && (
                  // biome-ignore lint/performance/noImgElement: a 52px remote cover; next/image would need remotePatterns and the image optimizer for it.
                  <img src={track.coverUrl} alt="" width={52} height={52} />
                )}
                <span className={styles.musicPlayIcon}>
                  {isLoading ? <span className="spinner" /> : <Icon name={isPlaying ? "stop" : "play"} size={16} />}
                </span>
              </Toggle>
              <div className={styles.musicMeta}>
                <strong title={option.label}>{track ? track.title : option.label}</strong>
                {track && <small>{track.artist}</small>}
                {option.description && <p>{option.description}</p>}
              </div>
              <Button
                className="button"
                disabled={disabled || waiting || submitting !== null}
                onClick={() => choose(option.id)}
                pendingAnnouncement="Picking the track"
              >
                {submitting === option.id || picked === option.id ? "Picked" : "Use"}
              </Button>
            </li>
          );
        })}
      </ul>
      <footer>
        <Button className={styles.linkButton} disabled={disabled || waiting || submitting !== null} onClick={() => choose("none")}>
          No music
        </Button>
        <small>{preview.error || (waiting ? "Getting the track…" : "Or type what you’d like instead.")}</small>
      </footer>
    </section>
  );
}

/** Any other question or approval the agent asks: its prompt and option buttons. */
export function QuestionCard({
  interaction,
  disabled,
  onAnswer,
}: {
  interaction: Interaction;
  disabled: boolean;
  onAnswer: (optionId: string) => Promise<void>;
}) {
  if (interaction.status !== "open") return null;
  const answered = interaction.answer !== undefined;
  return (
    <section className={styles.musicPicker} aria-label="Question from the editor">
      <header>
        {interaction.request.title && <strong>{interaction.request.title}</strong>}
        <p>{interaction.request.prompt}</p>
      </header>
      {interaction.request.options?.length ? (
        <div className={styles.questionOptions}>
          {interaction.request.options.map(option => (
            <Button
              key={option.id}
              className="button"
              disabled={disabled || answered}
              title={option.description}
              onClick={() => onAnswer(option.id)}
            >
              {option.label}
            </Button>
          ))}
        </div>
      ) : (
        <footer>
          <small>Reply in the chat below.</small>
        </footer>
      )}
    </section>
  );
}
