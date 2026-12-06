"use client";

import { useState } from "react";
import type { PublicProject } from "@/lib/studio/project";
import { Icon } from "./icons";
import { formatBytes, formatSeconds } from "./upload";

export type Selection = { kind: "render" | "clip"; id: string } | null;
type Render = PublicProject["renders"][number];
type Clip = PublicProject["clips"][number];

function Player({ src, label, autoPlay }: { src: string; label: string; autoPlay: boolean }) {
  const [failed, setFailed] = useState(false);
  return <div className="player">
    <video key={src} src={src} controls playsInline loop={autoPlay} autoPlay={autoPlay} muted={autoPlay}
      preload="metadata" aria-label={label} onError={() => setFailed(true)} />
    {failed && <p className="player-error" role="status">This browser can’t play the file here. Try downloading it.</p>}
  </div>;
}

function RenderDetails({ render, renders, clips, onSelect }: { render: Render; renders: Render[]; clips: Clip[]; onSelect: (selection: Selection) => void }) {
  const name = (id: string) => clips.find(clip => clip.id === id)?.name ?? "Clip";
  return <div className="details">
    <div className="details-head">
      <div><h2>{render.title}</h2><p>{render.summary}</p></div>
      <div className="details-actions">
        {renders.length > 1 && <div className="versions" role="group" aria-label="Version">
          {renders.map((item, index) =>
            <button key={item.id} type="button" className={item.id === render.id ? "active" : undefined}
              aria-pressed={item.id === render.id} title={`${item.title} · ${item.durationSec.toFixed(1)} s`}
              onClick={() => onSelect({ kind: "render", id: item.id })}>v{index + 1}</button>)}
        </div>}
        <a className="button" href={render.downloadUrl} download="lookloop-reel.mp4"><Icon name="download" size={16} /> Download</a>
      </div>
    </div>
    <ol className="shots">{render.segments.map((segment, index) =>
      <li key={index}>
        <span className="shot-index">{index + 1}</span>
        <div><strong>{name(segment.clipId)}</strong> <span className="muted">{formatSeconds(segment.startSec)}–{formatSeconds(segment.endSec)}</span>
          {segment.overlay && <span className="overlay-tag">“{segment.overlay}”</span>}
          <p>{segment.reason}</p></div>
      </li>)}
    </ol>
    {render.caption && <p className="caption"><span className="muted">Caption</span> {render.caption}</p>}
  </div>;
}

export function PreviewPanel({ project, selection, onSelect, freshRenderId }: {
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

  return <section className="preview" aria-label="Preview">
    <div className="stage">
      {render ? <Player src={render.videoUrl} label={render.title} autoPlay={render.id === freshRenderId} />
        : clip ? <Player src={clip.url} label={clip.name} autoPlay={false} />
        : <div className="stage-empty">
          <Icon name="play" size={26} />
          <p>{empty ? "Your edits will play here." : "Select a clip or render below."}</p>
        </div>}
    </div>

    {render && <RenderDetails render={render} renders={renders} clips={clips} onSelect={onSelect} />}
    {clip && <div className="details"><div className="details-head"><div>
      <h2 title={clip.name}>{clip.name}</h2>
      <p>{[clip.durationSec ? formatSeconds(clip.durationSec) : null, formatBytes(clip.size), clip.analyzed ? "Analyzed" : "Not analyzed yet"].filter(Boolean).join(" · ")}</p>
      {clip.description && <p className="muted">{clip.description}</p>}
    </div></div></div>}

    {!empty && <div className="bin">
      {renders.length > 0 && <div className="bin-group">
        <h3>Renders</h3>
        <ul>{[...renders].reverse().map((item, index) =>
          <li key={item.id}><button type="button" className={"bin-item" + (render?.id === item.id ? " selected" : "")} onClick={() => onSelect({ kind: "render", id: item.id })}>
            <span className="thumb portrait"><video src={item.videoUrl + "#t=0.5"} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} /></span>
            <span className="bin-label"><strong>{item.title}</strong><small>v{renders.length - index} · {item.durationSec.toFixed(1)} s</small></span>
          </button></li>)}
        </ul>
      </div>}
      {clips.length > 0 && <div className="bin-group">
        <h3>Source clips</h3>
        <ul>{clips.map(item =>
          <li key={item.id}><button type="button" className={"bin-item" + (clip?.id === item.id ? " selected" : "")} onClick={() => onSelect({ kind: "clip", id: item.id })}>
            <span className="thumb"><video src={item.url + "#t=0.5"} preload="metadata" muted playsInline aria-hidden="true" tabIndex={-1} /></span>
            <span className="bin-label"><strong title={item.name}>{item.name}</strong><small>{item.durationSec ? formatSeconds(item.durationSec) : formatBytes(item.size)}</small></span>
          </button></li>)}
        </ul>
      </div>}
    </div>}
  </section>;
}
