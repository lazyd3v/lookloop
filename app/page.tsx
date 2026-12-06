"use client";

import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { Icon } from "./studio/icons";
import { Studio } from "./studio/studio";
import { readJson } from "./studio/upload";

type Access = "loading" | "required" | "allowed" | "error";

export default function Home() {
  const [access, setAccess] = useState<Access>("loading");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function check() {
    setAccess("loading");
    try {
      const state = z.object({ required: z.boolean(), authenticated: z.boolean() })
        .parse(await readJson(await fetch("/api/access", { cache: "no-store" })));
      setAccess(state.required && !state.authenticated ? "required" : "allowed");
    } catch { setAccess("error"); }
  }

  useEffect(() => { void check(); }, []);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true); setError("");
    try {
      await readJson(await fetch("/api/access", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) }));
      setPassword("");
      await check();
    } catch (e) { setError(e instanceof Error ? e.message : "Couldn’t unlock the studio."); }
    finally { setSubmitting(false); }
  }

  if (access === "allowed") return <Studio />;

  return <main className="gate">
    <div className="gate-card">
      <div className="brand"><span className="brand-mark"><Icon name="spark" size={16} /></span> lookloop</div>
      {access === "required" ? <form onSubmit={unlock}>
        <h1>Unlock the studio</h1>
        <p>This private studio requires an access password.</p>
        <label htmlFor="password">Studio password</label>
        <input id="password" type="password" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" required autoFocus />
        {error && <p className="gate-error" role="alert">{error}</p>}
        <button className="button primary" disabled={submitting}><Icon name="lock" size={16} /> {submitting ? "Unlocking…" : "Unlock"}</button>
      </form> : access === "error" ? <>
        <h1>Can’t open the studio</h1>
        <p>Check your connection and try again.</p>
        <button className="button primary" onClick={() => void check()}>Retry</button>
      </> : <p role="status">Opening the studio…</p>}
    </div>
  </main>;
}
