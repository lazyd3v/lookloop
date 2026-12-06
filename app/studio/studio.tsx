"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { PublicProject } from "@/lib/studio/project";
import { validJobId } from "@/lib/server/media-paths";
import { ChatPanel, savedMessages } from "./chat-panel";
import { PreviewPanel, type Selection } from "./preview-panel";
import { readJson } from "./upload";

const projectKey = "lookloop-project";

function initialProjectId() {
  try {
    const saved = localStorage.getItem(projectKey);
    if (saved && validJobId(saved)) return saved;
  } catch { /* Storage blocked: the project lasts for this page only. */ }
  return crypto.randomUUID();
}

function projectTitle(projectId: string, project: PublicProject | null) {
  const latest = project?.renders.at(-1)?.title;
  if (latest) return latest;
  const first = savedMessages(projectId).find(m => m.role === "user")
    ?.parts.flatMap(part => part.type === "text" ? [part.text] : []).join(" ");
  return first ? first.slice(0, 80) : "New edit";
}

export function Studio() {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [project, setProject] = useState<PublicProject | null>(null);
  const [selection, setSelection] = useState<Selection>(null);
  const [freshRenderId, setFreshRenderId] = useState<string | null>(null);
  const known = useRef<{ renders: Set<string>; loaded: boolean }>({ renders: new Set(), loaded: false });

  useEffect(() => { setProjectId(initialProjectId()); }, []);
  useEffect(() => {
    if (!projectId) return;
    try { localStorage.setItem(projectKey, projectId); } catch { /* ignore */ }
  }, [projectId]);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    try {
      const next = await readJson(await fetch(`/api/projects/${projectId}`, { cache: "no-store" })) as PublicProject;
      if (next.id !== projectId) return;
      setProject(next);
      const newest = next.renders.at(-1);
      const unseen = next.renders.filter(r => !known.current.renders.has(r.id));
      const firstLoad = !known.current.loaded;
      known.current = { renders: new Set(next.renders.map(r => r.id)), loaded: true };
      if (newest && unseen.length && !firstLoad) {
        // A new render takes over the preview as soon as it lands.
        setFreshRenderId(newest.id);
        setSelection({ kind: "render", id: newest.id });
        return;
      }
      setSelection(current => {
        if (current) return current;
        if (newest) return { kind: "render", id: newest.id };
        return next.clips[0] ? { kind: "clip", id: next.clips[0].id } : null;
      });
    } catch { /* Keep the current preview; the next activity refreshes it. */ }
  }, [projectId]);

  useEffect(() => {
    setProject(null);
    setSelection(null);
    setFreshRenderId(null);
    known.current = { renders: new Set(), loaded: false };
    void refresh();
  }, [refresh]);

  function newProject() {
    setProjectId(crypto.randomUUID());
  }

  if (!projectId) return <div className="studio-loading" role="status">Opening the studio…</div>;

  return <div className="studio">
    <PreviewPanel project={project} selection={selection} onSelect={setSelection} freshRenderId={freshRenderId} />
    <ChatPanel key={projectId} projectId={projectId} title={projectTitle(projectId, project)}
      onActivity={() => void refresh()} onNewProject={newProject} />
  </div>;
}
