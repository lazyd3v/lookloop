"use client";

import { Button } from "@ui-sdk/react/button";
import { Listbox, ListboxGroup, ListboxGroupLabel, ListboxItem } from "@ui-sdk/react/listbox";
import { useState } from "react";
import type { PublicProject } from "@/lib/studio/project";
import { Icon } from "./icons";
import styles from "./preview-panel.module.css";
import { formatBytes, formatSeconds } from "./upload";

export type Selection = { kind: "render" | "clip"; id: string } | null;
type Render = PublicProject["renders"][number];
type Clip = PublicProject["clips"][number];

function parseSelection(value: string): Selection {
  const [kind, ...id] = value.split(":");
  return { kind: kind === "render" ? "render" : "clip", id: id.join(":") };
}

function Player({ src, label, autoPlay }: { src: string; label: string; autoPlay: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className={styles.player}>
      <video
        key={src}
        src={src}
        controls
        playsInline
        loop={autoPlay}
        autoPlay={autoPlay}
        muted={autoPlay}
        preload="metadata"
        aria-label={label}
        onError={() => setFailed(true)}
      />
      {failed && (
        <p className={styles.playerError} role="status">
          This browser can’t play the file here. Try downloading it.
        </p>
      )}
    </div>
  );
}

function RenderDetails({ render, clips }: { render: Render; clips: Clip[] }) {
  const name = (id: string) => clips.find(clip => clip.id === id)?.name ?? "Clip";
  return (
    <div className={styles.details}>
      <div className={styles.detailsHead}>
        <div>
          <h2>{render.title}</h2>
          <p>{render.summary}</p>
        </div>
        <Button className="button" render={<a href={render.downloadUrl} download="lookloop-reel.mp4" />}>
          <Icon name="download" size={16} /> Download
        </Button>
      </div>
      <ol className={styles.shots}>
        {render.segments.map((segment, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a render's shot list is fixed and can repeat the same clip and window.
          <li key={index}>
            <span className={styles.shotIndex}>{index + 1}</span>
            <div>
              <strong>{name(segment.clipId)}</strong>{" "}
              <span className="muted">
                {formatSeconds(segment.startSec)}–{formatSeconds(segment.endSec)}
              </span>
              {segment.overlay && <span className={styles.overlayTag}>“{segment.overlay}”</span>}
              <p>{segment.reason}</p>
            </div>
          </li>
        ))}
      </ol>
      {render.music && (
        <p className={styles.caption}>
          <span className="muted">Music</span> {render.music.title} — {render.music.artist} <span className="muted">· Epidemic Sound</span>
        </p>
      )}
      {render.caption && (
        <p className={styles.caption}>
          <span className="muted">Caption</span> {render.caption}
        </p>
      )}
    </div>
  );
}

export function PreviewPanel({
  project,
  selection,
  onSelect,
  freshRenderId,
}: {
  project: PublicProject | null;
  selection: Selection;
  onSelect: (selection: Selection) => void;
  freshRenderId: string | null;
}) {
  const renders = project?.renders ?? [];
  const clips = project?.clips ?? [];
  const render = selection?.kind === "render" ? renders.find(r => r.id === selection.id) : undefined;
  const clip = selection?.kind === "clip" ? clips.find(c => c.id === selection.id) : undefined;
  const empty = !renders.length && !clips.length;

  return (
    <section className={styles.preview} aria-label="Preview">
      <div className={styles.stage}>
        {render ? (
          <Player src={render.videoUrl} label={render.title} autoPlay={render.id === freshRenderId} />
        ) : clip ? (
          <Player src={clip.url} label={clip.name} autoPlay={false} />
        ) : (
          <div className={styles.stageEmpty}>
            <Icon name="play" size={26} />
            <p>{empty ? "Your edits will play here." : "Select a clip or render below."}</p>
          </div>
        )}
      </div>

      {render && <RenderDetails render={render} clips={clips} />}
      {clip && (
        <div className={styles.details}>
          <div className={styles.detailsHead}>
            <div>
              <h2 title={clip.name}>{clip.name}</h2>
              <p>
                {[
                  clip.durationSec ? formatSeconds(clip.durationSec) : null,
                  formatBytes(clip.size),
                  clip.analyzed ? "Analyzed" : "Not analyzed yet",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {clip.description && <p className="muted">{clip.description}</p>}
            </div>
          </div>
        </div>
      )}

      {!empty && (
        <Listbox
          className={styles.bin}
          aria-label="Media"
          activation="manual"
          value={selection ? `${selection.kind}:${selection.id}` : null}
          onValueChange={value => {
            if (value) onSelect(parseSelection(value));
          }}
        >
          {renders.length > 0 && (
            <ListboxGroup className={styles.binGroup}>
              <ListboxGroupLabel className={styles.binHeading}>Renders</ListboxGroupLabel>
              {[...renders].reverse().map((item, index) => (
                <ListboxItem key={item.id} value={`render:${item.id}`} className={styles.binItem}>
                  <span className={styles.thumb}>
                    <video src={`${item.videoUrl}#t=0.5`} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} />
                  </span>
                  <span className={styles.binLabel}>
                    <strong>{item.title}</strong>
                    <small>
                      v{renders.length - index} · {item.durationSec.toFixed(1)} s
                    </small>
                  </span>
                </ListboxItem>
              ))}
            </ListboxGroup>
          )}
          {clips.length > 0 && (
            <ListboxGroup className={styles.binGroup}>
              <ListboxGroupLabel className={styles.binHeading}>Source clips</ListboxGroupLabel>
              {clips.map(item => (
                <ListboxItem key={item.id} value={`clip:${item.id}`} className={styles.binItem}>
                  <span className={styles.thumb}>
                    <video src={`${item.url}#t=0.5`} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} />
                  </span>
                  <span className={styles.binLabel}>
                    <strong title={item.name}>{item.name}</strong>
                    <small>{item.durationSec ? formatSeconds(item.durationSec) : formatBytes(item.size)}</small>
                  </span>
                </ListboxItem>
              ))}
            </ListboxGroup>
          )}
        </Listbox>
      )}
    </section>
  );
}
