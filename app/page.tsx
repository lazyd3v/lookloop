"use client";

import { upload } from "@vercel/blob/client";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { z } from "zod";
import { ReelReview } from "./reel-review";
import { reelResultSchema, type ReelResult } from "@/lib/reel-catalog";

const minFiles = 3, maxFiles = 6, maxBytes = 100_000_000, maxTotalBytes = 350_000_000;
const mediaTypes: Record<string, string> = {mp4: "video/mp4", mov: "video/quicktime"};
const jobShape = z.object({
  status: z.enum(["queued", "processing", "completed", "failed"]),
  progress: z.number().finite().optional(),
  message: z.string().optional(),
  result: reelResultSchema.optional(),
});
const jobIdShape = z.string().regex(/^[a-z\d-]{4,100}$/i);
type Input = {id:string; file:File; url:string};
type Progress = {label:string; percent:number | null; detail?:string};

async function readJson(response: Response) {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? data.error : `The request failed (${response.status}). Try again.`);
  }
  return data;
}
const ext = (name:string) => name.split(".").pop()?.toLowerCase() || "";
const pause = (ms:number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const mb = (bytes:number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

function Icon({name, size = 20}: {name:"upload" | "film" | "spark" | "close" | "arrow" | "lock";size?:number}) {
  const paths = {
    upload:<><path d="M12 16V4m-5 5 5-5 5 5"/><path d="M4 15v5h16v-5"/></>,
    film:<><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 3v18M16 3v18M5 8h3m8 0h3M5 16h3m8 0h3"/></>,
    spark:<><path d="M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z"/></>,
    close:<path d="m6 6 12 12M18 6 6 18"/>,
    arrow:<path d="M4 12h15m-6-6 6 6-6 6"/>,
    lock:<><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></>,
  };
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

export default function Home() {
  const [auth, setAuth] = useState<"loading"|"required"|"allowed"|"error">("loading");
  const [authError, setAuthError] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [inputs, setInputs] = useState<Input[]>([]);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<Progress|null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ReelResult|null>(null);
  const [jobId, setJobId] = useState<string|null>(null);
  const starting = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultRef = useRef<HTMLElement>(null);
  const clientUrls = useRef(new Set<string>());
  const uploadCache = useRef(new Map<string, string>());

  async function checkAccess() {
    setAuth("loading");
    try {
      const access = z.object({required:z.boolean(), authenticated:z.boolean()}).parse(await readJson(await fetch("/api/access", {cache:"no-store"})));
      setAuth(access.required && !access.authenticated ? "required" : "allowed");
      if (!access.required || access.authenticated) {
        const saved = sessionStorage.getItem("lookloop-job");
        if (jobIdShape.safeParse(saved).success) setJobId(saved);
      }
    } catch { setAuth("error"); }
  }

  useEffect(() => {
    void checkAccess();
    const urls = clientUrls.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); urls.clear(); };
  }, []);

  useEffect(() => {
    if (!jobId) return;
    let stop = false;
    let failures = 0;
    async function poll() {
      if (stop) return;
      setProgress((current) => current || {label:"Opening your edit", percent:null});
      for (let attempt = 0; attempt < 420 && !stop; attempt++) {
        try {
          const response = await fetch("/api/reels/" + jobId, {cache:"no-store"});
          if (stop) return;
          if (response.status === 404) {
            sessionStorage.removeItem("lookloop-job");
            setError("This Reel is no longer available. Start a new edit with your clips.");
            setJobId(null); setProgress(null); return;
          }
          if (response.status === 401) {
            setJobId(null); setProgress(null); setAuth("required"); return;
          }
          const state = jobShape.parse(await readJson(response));
          failures = 0;
          if (state.status === "completed") {
            if (!state.result) throw new Error("The edit has no playable result.");
            setResult(state.result);
            setProgress(null);
            requestAnimationFrame(() => resultRef.current?.focus());
            return;
          }
          if (state.status === "failed") {
            uploadCache.current.clear();
            setError(state.message || "Couldn’t finish the Reel. Check your clips and try again.");
            sessionStorage.removeItem("lookloop-job");
            setJobId(null); setProgress(null); return;
          }
          const percent = typeof state.progress === "number" ? Math.max(27, Math.min(99, state.progress)) : null;
          setProgress({label: state.status === "queued" ? "Your clips are in the queue" : "Creating your Reel", detail:state.message, percent});
        } catch {
          if (++failures >= 5) {
            setError("Lost the connection to this edit. Check your network and reopen it.");
            setProgress(null); return;
          }
        }
        await pause(2000);
      }
      if (!stop) { setError("Your edit is taking longer than expected. Reopen it to check again."); setProgress(null); }
    }
    void poll();
    return () => { stop = true; };
  }, [jobId]);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true); setAuthError("");
    try {
      await readJson(await fetch("/api/access",{method:"POST", headers:{"content-type":"application/json"},body:JSON.stringify({password})}));
      setPassword(""); await checkAccess();
    } catch (e) { setAuthError(e instanceof Error ? e.message : "Couldn’t unlock the studio."); }
    finally { setSubmitting(false); }
  }

  function addFiles(files: File[]) {
    if (progress || !files.length) return;
    let warning = "";
    const next = [...inputs];
    for (const file of files) {
      if (next.length >= maxFiles) { warning = "A Reel can use up to 6 clips."; break; }
      if (!Object.hasOwn(mediaTypes, ext(file.name)) || !file.size || file.size > maxBytes || file.name.length > 150) {
        warning = "Use MP4 or MOV clips up to 100 MB each, with short filenames.";
        continue;
      }
      if (next.some((item) => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified)) continue;
      if (next.reduce((sum, item) => sum + item.file.size, file.size) > maxTotalBytes) {
        warning = "Keep the combined clip size to 350 MB or less.";
        continue;
      }
      const url = URL.createObjectURL(file);
      clientUrls.current.add(url);
      next.push({id:crypto.randomUUID(), file, url});
    }
    setInputs(next);
    setError(warning);
  }

  function remove(input: Input) {
    URL.revokeObjectURL(input.url);
    clientUrls.current.delete(input.url);
    uploadCache.current.delete(input.id);
    setInputs(inputs.filter((item) => item.id !== input.id));
    setError("");
  }

  function restart(clearFiles = false) {
    sessionStorage.removeItem("lookloop-job");
    setJobId(null); setResult(null); setError("");
    if (clearFiles) {
      for (const url of clientUrls.current) URL.revokeObjectURL(url);
      clientUrls.current.clear(); uploadCache.current.clear(); setInputs([]);
    }
  }

  async function generate() {
    if (inputs.length < minFiles || progress || starting.current) return;
    starting.current = true;
    restart();
    setProgress({label:"Uploading source clips", percent:0,detail:`0 of ${inputs.length} clips uploaded`});
    try {
      const mode = z.object({direct:z.boolean()}).parse(await readJson(await fetch("/api/uploads", {cache:"no-store"})));
      const clips = [];
      for (const {id,file} of inputs) {
        const step = clips.length;
        const contentType = mediaTypes[ext(file.name)];
        const prior = uploadCache.current.get(id);
        let pathname = prior;
        if (!pathname && mode.direct) {
          const path = `clips/${crypto.randomUUID()}.${ext(file.name)}`;
          const blob = await upload(path, file, {access:"private", contentType, handleUploadUrl:"/api/uploads", multipart:true,
            onUploadProgress: ({percentage}) => setProgress({label:"Uploading source clips", percent:Math.round((step + percentage / 100) / inputs.length * 25),detail:`Uploading clip ${step + 1} of ${inputs.length}`}),
          });
          pathname = blob.pathname;
        } else if (!pathname) {
          const body = await readJson(await fetch("/api/uploads?" + new URLSearchParams({name:file.name,id}),{method:"POST",headers:{"content-type":contentType},body:file}));
          pathname = z.object({pathname:z.string().min(1)}).parse(body).pathname;
        }
        if (!pathname) throw new Error("The upload did not return a clip location.");
        uploadCache.current.set(id, pathname);
        clips.push({id,name:file.name,pathname});
        setProgress({label:"Uploading source clips",percent:Math.round(clips.length / inputs.length * 25),detail:`${clips.length} of ${inputs.length} clips uploaded`});
      }
      const {jobId:id} = z.object({jobId:jobIdShape}).parse(await readJson(await fetch("/api/reels", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clips})})));
      sessionStorage.setItem("lookloop-job", id);
      setProgress({label:"Preparing your edit",percent:26});
      setJobId(id);
    } catch (e) {
      setProgress(null);
      setError(e instanceof z.ZodError ? "The studio returned an unexpected response. Try again." : e instanceof Error ? e.message : "Couldn’t start the edit. Try again.");
    } finally { starting.current = false; }
  }

  function reopen() { if (jobId) { const id = jobId; setError(""); setJobId(null); window.setTimeout(() => setJobId(id), 20); } }
  function picked(e: ChangeEvent<HTMLInputElement>) { addFiles(Array.from(e.target.files || [])); e.target.value = ""; }

  return <main className="shell">
    <header className="topbar">
      <div className="brand"><span className="brand-icon" aria-hidden="true"><Icon name="spark" size={18} /></span> lookloop<span className="brand-period">.</span></div>
      <span className="topbar-label">CREATOR STUDIO</span>
    </header>

    <div className="studio">
      <div className="masthead">
        <div className="eyebrow masthead-kicker"><span className="kicker-dot"/> THE REEL STUDIO</div>
        <h1>Good footage.<br/><em>Better cut.</em></h1>
        <p>Turn your outfit clips into a vertical Reel. LookLoop picks the moments, makes the cut, and shows you why it works.</p>
      </div>

      {auth !== "allowed" ? <section className="panel access-panel" aria-labelledby="access-title">
        <div className="feature-icon"><Icon name="lock" /></div>
        {auth === "required" ? <>
          <h2 id="access-title">Unlock the studio</h2><p>This private studio requires an access password.</p>
          <form onSubmit={unlock}><label htmlFor="password">Studio password</label><input id="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" required />
            {authError && <p className="notice" role="alert">{authError}</p>}
            <button className="button primary" disabled={submitting}>{submitting ? "Unlocking…" : "Unlock studio"}<Icon name="arrow" size={18}/></button>
          </form>
        </> : auth === "error" ? <><h2 id="access-title">Can’t open the studio</h2><p>Check your connection and try again.</p><button className="button primary" onClick={() => void checkAccess()}>Retry</button></> : <p role="status">Opening the studio…</p>}
      </section> : result ? <section ref={resultRef} className="result-section" tabIndex={-1} aria-labelledby="ready-title">
        <div className="section-heading"><div><p className="eyebrow">02 / REVIEW</p><h2 id="ready-title">Your Reel is ready.</h2></div><button className="text-button" onClick={() => restart(true)}>New edit <Icon name="arrow" size={17}/></button></div>
        <ReelReview key={jobId} result={result}/>
      </section> :
      <section className="panel work-panel" aria-labelledby="input-title">
        <div className="section-heading"><div><p className="eyebrow">01 / SOURCE FOOTAGE</p><h2 id="input-title">Add your clips</h2></div><span className="file-count">{inputs.length} / {maxFiles}</span></div>
        <input ref={inputRef} type="file" accept=".mp4,.mov,video/mp4,video/quicktime" multiple onChange={picked} hidden />
        {inputs.length < maxFiles && !progress && <button type="button" className={"dropzone" + (dragging ? " dragging" : "")}
          onDragOver={(event) => {event.preventDefault();setDragging(true);}} onDragLeave={() => setDragging(false)}
          onDrop={(event) => {event.preventDefault();setDragging(false);addFiles(Array.from(event.dataTransfer.files));}}
          onClick={() => inputRef.current?.click()}>
          <span className="feature-icon"><Icon name="upload" /></span>
          <strong>{inputs.length ? "Add more clips" : "Drop your videos here"}</strong>
          <span><b>Choose files</b> or drag and drop</span>
          <small>MP4 or MOV · Up to 2 min and 100 MB per clip · 350 MB total</small>
        </button>}
        {inputs.length > 0 && <ul className="input-list" aria-label="Source clips">{inputs.map((input,index) => <li className="input-clip" key={input.id}>
          <div className="thumb"><Icon name="film" size={18}/><video muted playsInline preload="metadata" src={input.url + "#t=0.1"} aria-hidden="true" onError={(e) => {e.currentTarget.hidden=true;}}/></div>
          <div className="file-name"><strong title={input.file.name}>{input.file.name}</strong><small>Clip {index + 1} · {mb(input.file.size)}</small></div>
          {!progress && <button type="button" className="icon-button" onClick={() => remove(input)} aria-label={`Remove ${input.file.name}`}><Icon name="close" size={17}/></button>}
        </li>)}</ul>}
        {progress && <div aria-live="polite" className="progress-box"><strong>{progress.label}</strong>
          {progress.detail && <p>{progress.detail}</p>}
          <progress max={100} value={progress.percent ?? undefined} aria-label={progress.label}/></div>}
        {error && <p className="notice" role="alert">{error}</p>}
        <div className="panel-foot">
          <p>{jobId ? "You can come back to this tab to check your edit." : "Use 3–6 real clips with 15+ seconds total. Nothing is posted automatically."}</p>
          {!progress && jobId ? <div className="retry"><button className="text-button" onClick={() => restart()}>Start over</button><button className="button primary" onClick={reopen}>Reopen edit <Icon name="arrow" size={18}/></button></div> :
            <button className="button primary" type="button" disabled={inputs.length < minFiles || Boolean(progress)} onClick={() => void generate()}><Icon name="spark" size={18}/> Generate Reel <Icon name="arrow" size={18}/></button>}
        </div>
      </section>}

      <aside className="format-note"><Icon name="film" size={18}/><span>VERTICAL VIDEO · 9:16 · MP4</span><span className="note-divider"/><span>MADE FROM YOUR FOOTAGE</span></aside>
    </div>
    <footer><span>LOOKLOOP STUDIO</span><span>FROM CLIPS TO CUT.</span></footer>
  </main>;
}
