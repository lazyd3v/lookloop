"use client";

import { upload } from "@vercel/blob/client";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { z } from "zod";
import { ReelReview } from "./reel-review";
import { reelResultSchema, type ReelResult } from "@/lib/reel-catalog";

import { MAX_CLIP_BYTES, MAX_TOTAL_CLIP_BYTES, validJobId, videoExtension } from "@/lib/server/media-paths";
import { clipPath, pendingFile, readDraft, removePendingFile, sameFile, saveDraft, savePendingFile, type DraftClip } from "@/lib/client/clip-draft";

const minFiles = 3, maxFiles = 6;
const mediaTypes: Record<string, string> = {mp4: "video/mp4", mov: "video/quicktime"};
const jobShape = z.object({
  status: z.enum(["queued", "processing", "completed", "failed"]),
  progress: z.number().finite().optional(),
  message: z.string().optional(),
  result: reelResultSchema.optional(),
});
const jobIdShape = z.string().refine(validJobId);
type Input = DraftClip & {file?:File; url?:string};
type Progress = {label:string; percent:number | null; detail?:string};

async function readJson(response: Response) {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof data?.error === "string" ? data.error : `The request failed (${response.status}). Try again.`);
  }
  return data;
}
const pause = (ms:number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const mb = (bytes:number) => bytes >= 1_000_000_000 ? "1 GB" : `${(bytes / 1_000_000).toFixed(1)} MB`;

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
  const inputsRef = useRef<Input[]>([]);
  const jobRef = useRef<string|null>(null);
  const restoring = useRef(0);
  const [restoreWarning, setRestoreWarning] = useState("");
  const fileWrites = useRef(new Map<string, Promise<unknown>>());
  const [checkingClips, setCheckingClips] = useState(false);
  const needsOriginal = inputs.some(input => !input.uploaded && !input.file);

  function persist(next: Input[], id: string | null) {
    inputsRef.current = next;
    jobRef.current = id;
    const clips = next.map(({id, name, size, lastModified, uploaded}) => ({id, name, size, lastModified, uploaded}));
    try {
      if (!saveDraft(localStorage, {clips, jobId:id})) throw new Error();
    } catch { setRestoreWarning("This browser won’t remember clips after you leave. Keep this page open while uploading."); }
    setInputs(next);
    setJobId(id);
  }

  function dropPending(id: string) {
    const queued = fileWrites.current.get(id) ?? Promise.resolve();
    void queued.finally(() => {
      if (fileWrites.current.get(id) === queued) fileWrites.current.delete(id);
      return removePendingFile(id).catch(() => {});
    }).catch(() => {});
  }

  function rememberFile(input: Input, file: File): Input {
    const url = URL.createObjectURL(file);
    clientUrls.current.add(url);
    const write = savePendingFile(input.id, file).catch(() => {
      if (inputsRef.current.some(row => row.id === input.id && !row.uploaded)) {
        setRestoreWarning("This browser couldn’t keep a copy of some files. If you leave before they upload, you may need to select them again.");
      }
    });
    fileWrites.current.set(input.id, write);
    return {...input, file, url};
  }

  async function checkClip(input: DraftClip, signal?: AbortSignal) {
    const query = new URLSearchParams({pathname:clipPath(input), size:String(input.size)});
    return z.object({direct:z.boolean(), uploaded:z.boolean()})
      .parse(await readJson(await fetch("/api/uploads?" + query, {cache:"no-store", signal})));
  }

  async function checkAccess() {
    setAuth("loading");
    const version = ++restoring.current;
    try {
      const access = z.object({required:z.boolean(), authenticated:z.boolean()}).parse(await readJson(await fetch("/api/access", {cache:"no-store"})));
      if (version !== restoring.current) return;
      if (access.required && !access.authenticated) { setAuth("required"); return; }
      let draft = {clips: [] as DraftClip[], jobId: null as string|null};
      try {
        draft = readDraft(localStorage);
        const previous = jobIdShape.safeParse(sessionStorage.getItem("lookloop-job"));
        if (!draft.jobId && previous.success) draft.jobId = previous.data;
        sessionStorage.removeItem("lookloop-job");
      } catch { /* Storage can be blocked; the current page still works. */ }
      const byId = new Map(inputsRef.current.map(clip => [clip.id, clip]));
      persist(draft.clips.length ? draft.clips.map(clip => byId.get(clip.id) ?? clip) : inputsRef.current, draft.jobId);
      setCheckingClips(Boolean(draft.clips.length));
      setAuth("allowed");
      const hydrated = await Promise.all(draft.clips.map(async (clip): Promise<Input> => {
        const current = byId.get(clip.id);
        let uploaded = current?.uploaded ?? clip.uploaded;
        try { uploaded = (await checkClip(clip, AbortSignal.timeout(6000))).uploaded; } catch { /* Keep the remembered state while offline. */ }
        let file: unknown = current?.file;
        if (!uploaded && !file) {
          try {
            file = await Promise.race([pendingFile(clip.id), pause(2000)]);
          } catch { /* Browser evicted pending files or storage is unavailable. */ }
        }
        if (version !== restoring.current) return clip;
        if (uploaded) { dropPending(clip.id); return {...clip, uploaded}; }
        if (file instanceof Blob) {
          const original = file instanceof File ? file : new File([file], clip.name, {lastModified:clip.lastModified, type:file.type});
          if (sameFile(clip, original)) {
            const url = current?.url ?? URL.createObjectURL(original);
            clientUrls.current.add(url);
            return {...clip, uploaded, file:original, url};
          }
        }
        return {...clip, uploaded};
      }));
      if (version !== restoring.current) return;
      if (draft.clips.length) persist(hydrated, jobRef.current);
      setCheckingClips(false);
    } catch { if (version === restoring.current) { setCheckingClips(false); setAuth("error"); } }
  }

  useEffect(() => {
    void checkAccess();
    const urls = clientUrls.current;
    return () => { restoring.current++; for (const url of urls) URL.revokeObjectURL(url); urls.clear(); };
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
            persist(inputsRef.current, null);
            setError("This Reel is no longer available. Your clips are still here for a new edit."); setProgress(null); return;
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
            persist(inputsRef.current, null);
            setError(state.message || "Couldn’t finish the Reel. Your uploaded clips are saved for a retry."); setProgress(null); return;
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
    if (progress || checkingClips || starting.current || !files.length) return;
    let warning = "";
    const next = [...inputsRef.current];
    for (const file of files) {
      if (!videoExtension(file.name) || !file.size || file.size > MAX_CLIP_BYTES || file.name.length > 150) {
        warning = "Use MP4 or MOV clips up to 1 GB each, with short filenames.";
        continue;
      }
      const existing = next.findIndex((item) => sameFile(item, file));
      if (existing >= 0) {
        if (!next[existing].file && !next[existing].uploaded) next[existing] = rememberFile(next[existing], file);
        continue;
      }
      if (next.length >= maxFiles) { warning = "A Reel can use up to 6 clips."; continue; }
      if (next.reduce((sum, item) => sum + item.size, file.size) > MAX_TOTAL_CLIP_BYTES) {
        warning = "Keep the combined clip size to 1 GB or less.";
        continue;
      }
      next.push(rememberFile({id:crypto.randomUUID(), name:file.name, size:file.size, lastModified:file.lastModified, uploaded:false}, file));
    }
    persist(next, jobRef.current);
    setError(warning);
  }

  function remove(input: Input) {
    if (input.url) { URL.revokeObjectURL(input.url); clientUrls.current.delete(input.url); }
    dropPending(input.id);
    persist(inputsRef.current.filter((item) => item.id !== input.id), jobRef.current);
    setError("");
  }

  function restart(clearFiles = false) {
    if (clearFiles) {
      for (const url of clientUrls.current) URL.revokeObjectURL(url);
      clientUrls.current.clear();
      for (const input of inputsRef.current) dropPending(input.id);
    }
    persist(clearFiles ? [] : inputsRef.current, null);
    setResult(null); setError("");
  }

  async function generate() {
    if (inputs.length < minFiles || progress || checkingClips || starting.current) return;
    starting.current = true;
    restart();
    setProgress({label:"Checking source clips", percent:0});
    try {
      const entries = [...inputsRef.current];
      const checks = await Promise.all(entries.map(input => checkClip(input)));
      // Detect a missing local original before uploading any remaining large clips.
      persist(entries.map((input,i) => ({...input, uploaded:checks[i].uploaded})), null);
      if (entries.some((input,i) => !checks[i].uploaded && !input.file)) {
        throw new Error("Select the missing original clips again or remove them. Your uploaded clips are still saved.");
      }
      const clips = [];
      for (const [step,input] of entries.entries()) {
        const {id,name,file} = input;
        const pathname = clipPath(input);
        if (!checks[step].uploaded && file) {
          const contentType = mediaTypes[videoExtension(name)!];
          setProgress({label:"Uploading source clips", percent:Math.round(step / entries.length * 25),detail:`Uploading clip ${step + 1} of ${entries.length}`});
          try {
            if (checks[step].direct) {
              const blob = await upload(pathname, file, {access:"private", contentType, handleUploadUrl:"/api/uploads", multipart:file.size > 5_000_000,
                onUploadProgress: ({percentage}) => setProgress({label:"Uploading source clips", percent:Math.round((step + percentage / 100) / entries.length * 25),detail:`Uploading clip ${step + 1} of ${entries.length}`}),
              });
              if (blob.pathname !== pathname) throw new Error("Unexpected clip location.");
            } else {
              const body = await readJson(await fetch("/api/uploads?" + new URLSearchParams({name,id}),{method:"POST",headers:{"content-type":contentType},body:file}));
              if (body?.pathname !== pathname) throw new Error("Unexpected clip location.");
            }
          } catch (error) {
            // If storage committed the file but the client lost the last response, keep it.
            const check = await checkClip(input, AbortSignal.timeout(6000)).catch(() => null);
            if (!check?.uploaded) throw error;
          }
        }
        persist(inputsRef.current.map(row => row.id === id ? {...row, uploaded:true} : row), null);
        dropPending(id);
        clips.push({id,name,pathname});
        setProgress({label:"Source clips saved",percent:Math.round(clips.length / entries.length * 25),detail:`${clips.length} of ${entries.length} clips ready`});
      }
      const {jobId:id} = z.object({jobId:jobIdShape}).parse(await readJson(await fetch("/api/reels", {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({clips})})));
      persist(inputsRef.current, id);
      setProgress({label:"Preparing your edit",percent:26});
    } catch (e) {
      setProgress(null);
      setError(e instanceof z.ZodError ? "The studio returned an unexpected response. Try again. Completed uploads are saved." : e instanceof Error ? e.message : "Couldn’t start the edit. Completed uploads are saved.");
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
        <div className="section-heading"><div><p className="eyebrow">02 / REVIEW</p><h2 id="ready-title">Your Reel is ready.</h2></div><button className="text-button" onClick={() => restart()}>Back to clips <Icon name="arrow" size={17}/></button></div>
        <ReelReview key={jobId} result={result}/>
      </section> :
      <section className="panel work-panel" aria-labelledby="input-title">
        <div className="section-heading"><div><p className="eyebrow">01 / SOURCE FOOTAGE</p><h2 id="input-title">Add your clips</h2></div><span className="file-count">{inputs.length} / {maxFiles}</span></div>
        <input ref={inputRef} type="file" accept=".mp4,.mov,video/mp4,video/quicktime" multiple onChange={picked} hidden />
        {(inputs.length < maxFiles || needsOriginal) && !progress && !checkingClips && <button type="button" className={"dropzone" + (dragging ? " dragging" : "")}
          onDragOver={(event) => {event.preventDefault();setDragging(true);}} onDragLeave={() => setDragging(false)}
          onDrop={(event) => {event.preventDefault();setDragging(false);addFiles(Array.from(event.dataTransfer.files));}}
          onClick={() => inputRef.current?.click()}>
          <span className="feature-icon"><Icon name="upload" /></span>
          <strong>{needsOriginal ? "Re-select missing clips" : inputs.length ? "Add more clips" : "Drop your videos here"}</strong>
          <span><b>Choose files</b> or drag and drop</span>
          <small>MP4 or MOV · Up to 2 min per clip · 1 GB total</small>
        </button>}
        {inputs.length > 0 && <ul className="input-list" aria-label="Source clips">{inputs.map((input,index) => <li className="input-clip" key={input.id}>
          <div className="thumb"><Icon name="film" size={18}/>{input.url && <video muted playsInline preload="metadata" src={input.url + "#t=0.1"} aria-hidden="true" onError={(e) => {e.currentTarget.hidden=true;}}/>}</div>
          <div className="file-name"><strong title={input.name}>{input.name}</strong><small>{checkingClips ? `Clip ${index + 1} · ${mb(input.size)}` : `${input.uploaded ? "Uploaded" : input.file ? "Ready to upload" : "Original needed"} · ${mb(input.size)}`}</small></div>
          {!progress && !checkingClips && <button type="button" className="icon-button" onClick={() => remove(input)} aria-label={`Remove ${input.name}`}><Icon name="close" size={17}/></button>}
        </li>)}</ul>}
        {progress && <div aria-live="polite" className="progress-box"><strong>{progress.label}</strong>
          {progress.detail && <p>{progress.detail}</p>}
          <progress max={100} value={progress.percent ?? undefined} aria-label={progress.label}/></div>}
        {checkingClips && <p role="status">Checking your saved clips…</p>}
        {needsOriginal && !checkingClips && <p className="notice">Select the missing originals, or <button type="button" className="text-button" onClick={() => void checkAccess()}>check uploaded clips again</button> if your connection was interrupted.</p>}
        {restoreWarning && <p role="status" className="notice">{restoreWarning}</p>}
        {error && <p className="notice" role="alert">{error}</p>}
        <div className="panel-foot">
          <p>{jobId ? "Your edit is saved in this browser so you can come back later." : "Use 3–6 clips with 15+ seconds total. Uploaded clips stay available in this browser."}</p>
          {!progress && jobId ? <div className="retry"><button className="text-button" onClick={() => restart()}>Start over</button><button className="button primary" onClick={reopen}>Reopen edit <Icon name="arrow" size={18}/></button></div> :
            <div className="retry">{inputs.length > 0 && !progress && !checkingClips && <button className="text-button" type="button" title="Clear this browser’s selection without deleting uploaded files" onClick={() => restart(true)}>Clear selection</button>}<button className="button primary" type="button" disabled={inputs.length < minFiles || Boolean(progress) || checkingClips || needsOriginal} onClick={() => void generate()}><Icon name="spark" size={18}/> Generate Reel <Icon name="arrow" size={18}/></button></div>}
        </div>
      </section>}

      <aside className="format-note"><Icon name="film" size={18}/><span>VERTICAL VIDEO · 9:16 · MP4</span><span className="note-divider"/><span>MADE FROM YOUR FOOTAGE</span></aside>
    </div>
    <footer><span>LOOKLOOP STUDIO</span><span>FROM CLIPS TO CUT.</span></footer>
  </main>;
}
