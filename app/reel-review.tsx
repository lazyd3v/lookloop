"use client";

import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { createContext, useContext, useState } from "react";
import { buildReelSpec, reelCatalog, validateReelSpec, type ReelResult } from "@/lib/reel-catalog";

const Media = createContext<Pick<ReelResult, "videoUrl" | "downloadUrl"> | null>(null);

function VideoResult() {
  const media = useContext(Media);
  const [error, setError] = useState(false);
  if (!media) return null;
  return <div className="review-video">
    <div className="video-shell">
      <video src={media.videoUrl} controls playsInline preload="metadata" onError={() => setError(true)} aria-label="Finished reel" />
      {error && <p role="status">Can’t play the preview here. Try downloading the MP4.</p>}
    </div>
    <a className="button primary download" href={media.downloadUrl} download="lookloop-reel.mp4">Download MP4 <span aria-hidden="true">↓</span></a>
  </div>;
}

function CopyCaption({text}: {text:string}) {
  const [label, setLabel] = useState("Copy caption");
  async function copy() {
    try { await navigator.clipboard.writeText(text); setLabel("Copied"); }
    catch { setLabel("Select the text to copy"); }
  }
  return <section className="review-card"><h3>Post caption</h3><p className="caption-text">{text}</p>
    <button className="text-button" type="button" onClick={copy}>{label}</button></section>;
}

function timestamp(value: number) {
  const whole = Math.floor(value);
  return `${Math.floor(whole / 60)}:${(whole % 60).toString().padStart(2, "0")}.${Math.floor(value * 10 + 1e-8) % 10}`;
}

const {registry} = defineRegistry(reelCatalog, { components: {
  Results: ({children}) => <>{children}</>,
  VideoResult: () => <VideoResult />,
  Summary: ({props}) => <section className="review-card"><p className="eyebrow">THE EDIT</p><h2>{props.title}</h2><p>{props.summary}</p></section>,
  Timeline: ({children}) => <section className="review-card"><h3>Selected clips</h3><ol className="timeline-list">{children}</ol></section>,
  Clip: ({props}) => <li className="timeline-clip"><div><strong>{props.name}</strong><span>{timestamp(props.inSeconds)}–{timestamp(props.outSeconds)}</span></div><p>{props.reason}</p></li>,
  Decisions: ({props}) => <section className="review-card"><h3>Editing decisions</h3>{props.items.length ?
    <ul className="decision-list">{props.items.map((item, i) => <li key={i}>{item}</li>)}</ul> : <p>No additional editing notes.</p>}</section>,
  Caption: ({props}) => <CopyCaption text={props.text} />,
}});

export function ReelReview({result}: {result: ReelResult}) {
  const supplied = validateReelSpec(result.uiSpec, result);
  const spec = supplied || buildReelSpec(result);
  return <Media.Provider value={{videoUrl: result.videoUrl, downloadUrl: result.downloadUrl}}>
    <JSONUIProvider registry={registry}><div className="review-grid"><Renderer spec={spec} registry={registry} /></div></JSONUIProvider>
  </Media.Provider>;
}
