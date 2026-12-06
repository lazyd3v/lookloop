"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@ui-sdk/react/button";
import { Field, FieldLabel } from "@ui-sdk/react/field";
import { PasswordInput, PasswordInputControl, PasswordInputToggle } from "@ui-sdk/react/password-input";
import { z } from "zod";
import { Icon } from "./studio/icons";
import styles from "./page.module.css";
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
      const state = z
        .object({ required: z.boolean(), authenticated: z.boolean() })
        .parse(await readJson(await fetch("/api/access", { cache: "no-store" })));
      setAccess(state.required && !state.authenticated ? "required" : "allowed");
    } catch {
      setAccess("error");
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once on mount; check is recreated every render.
  useEffect(() => {
    void check();
  }, []);

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await readJson(
        await fetch("/api/access", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) }),
      );
      setPassword("");
      await check();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t unlock the studio.");
    } finally {
      setSubmitting(false);
    }
  }

  if (access === "allowed") return <Studio />;

  return (
    <main className={styles.gate}>
      <div className={styles.gateCard}>
        <div className={styles.brand}>
          <span className={styles.brandMark}>
            <Icon name="spark" size={16} />
          </span>{" "}
          lookloop
        </div>
        {access === "required" ? (
          <form onSubmit={unlock}>
            <h1>Unlock the studio</h1>
            <p>This private studio requires an access password.</p>
            <Field className={styles.gateField}>
              <FieldLabel>Studio password</FieldLabel>
              <PasswordInput value={password} onValueChange={setPassword} required>
                <PasswordInputControl autoFocus />
                <PasswordInputToggle className="icon-button small" aria-label="Show password">
                  {state => <Icon name={state.visible ? "eyeOff" : "eye"} size={16} />}
                </PasswordInputToggle>
              </PasswordInput>
            </Field>
            {error && (
              <p className={styles.gateError} role="alert">
                {error}
              </p>
            )}
            <Button type="submit" className="button primary" disabled={submitting}>
              <Icon name="lock" size={16} /> {submitting ? "Unlocking…" : "Unlock"}
            </Button>
          </form>
        ) : access === "error" ? (
          <>
            <h1>Can’t open the studio</h1>
            <p>Check your connection and try again.</p>
            <Button className="button primary" onClick={() => check()}>
              Retry
            </Button>
          </>
        ) : (
          <p role="status">Opening the studio…</p>
        )}
      </div>
    </main>
  );
}
