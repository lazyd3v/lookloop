import { defineCatalog, type Spec } from "@json-render/core";
import { schema } from "@json-render/react/schema";
import { z } from "zod";

const content = z.string().min(1);
const schemas = {
  Results: z.object({}).strict(),
  VideoResult: z.object({}).strict(),
  Summary: z.object({ title: content.max(100), summary: content.max(700) }).strict(),
  Timeline: z.object({}).strict(),
  Clip: z.object({
    name: content.max(220),
    inSeconds: z.number().finite().min(0),
    outSeconds: z.number().finite().positive(),
    reason: content.max(500),
  }).strict(),
  Decisions: z.object({ items: z.array(content.max(400)).max(8) }).strict(),
  Caption: z.object({ text: content.max(1500) }).strict(),
};

export const reelCatalog = defineCatalog(schema, {
  components: {
    Results: { props: schemas.Results, description: "Root for a single vertical Reel review" },
    VideoResult: { props: schemas.VideoResult, description: "Preview and download. URL is not supplied by the spec." },
    Summary: { props: schemas.Summary, description: "Reel title and what the edit is about." },
    Timeline: { props: schemas.Timeline, description: "Container for selected Clip cards in edit order." },
    Clip: { props: schemas.Clip, description: "Source filename, in/out timestamps in seconds, and why it made the cut." },
    Decisions: { props: schemas.Decisions, description: "Concise editing decisions grounded in the source clips." },
    Caption: { props: schemas.Caption, description: "Optional social caption to copy." },
  },
  actions: {},
});

const mediaPath = z.string().max(2048).refine((url) => {
  if (!url.startsWith("/api/") || url.includes("\\") || /[\s\x00-\x1F\x7F]/.test(url)) return false;
  try {
    const parsed = new URL(url, "https://lookloop.invalid");
    return parsed.origin === "https://lookloop.invalid" && parsed.pathname.startsWith("/api/") && !parsed.hash;
  } catch { return false; }
});

export const reelResultSchema = z.object({
  title: content.max(100).optional(),
  summary: content.max(700),
  clips: z.array(schemas.Clip.refine((clip) => clip.outSeconds > clip.inSeconds)).nonempty(),
  decisions: z.array(content.max(400)).max(8),
  caption: content.max(1500).optional(),
  videoUrl: mediaPath,
  downloadUrl: mediaPath,
  uiSpec: z.unknown().optional(),
});

export type ReelResult = z.infer<typeof reelResultSchema>;

export const reelLayoutSchema = z.array(z.enum(["video", "summary", "timeline", "decisions", "caption"])).length(5);

export function buildReelSpec(result: Omit<ReelResult, "uiSpec" | "videoUrl" | "downloadUrl">, layout?: z.infer<typeof reelLayoutSchema>): Spec {
  const safeOrder = reelLayoutSchema.safeParse(layout);
  const order = safeOrder.success && new Set(safeOrder.data).size === 5 ? safeOrder.data : ["video", "summary", "timeline", "decisions", "caption"];
  const elements: Spec["elements"] = {
    review: { type: "Results", props: {}, children: order.filter((id) => id !== "caption" || Boolean(result.caption)) },
    video: { type: "VideoResult", props: {}, children: [] },
    summary: { type: "Summary", props: { title: result.title || "Your outfit edit", summary: result.summary }, children: [] },
    timeline: { type: "Timeline", props: {}, children: result.clips.map((_, i) => "clip-" + (i + 1)) },
    decisions: { type: "Decisions", props: { items: result.decisions }, children: [] },
  };
  result.clips.forEach((clip, i) => { elements["clip-" + (i + 1)] = { type: "Clip", props: clip, children: [] }; });
  if (result.caption) elements.caption = { type: "Caption", props: { text: result.caption }, children: [] };
  return { root: "review", elements };
}

const kind = z.enum(["Results", "VideoResult", "Summary", "Timeline", "Clip", "Decisions", "Caption"]);
const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/).refine((id) => !["constructor", "prototype", "__proto__"].includes(id));
const specShape = z.object({
  root: key,
  elements: z.record(key, z.object({ type: kind, props: z.record(z.string(), z.unknown()), children: z.array(key).optional() }).strict()),
}).strict();

// No bindings, model-provided URLs, HTML, events, state, overrides or actions.
// Check that timeline cards match the actual render inputs before accepting the layout.
export function validateReelSpec(value: unknown, result: ReelResult): Spec | null {
  const parsed = specShape.safeParse(value);
  if (!parsed.success) return null;
  const { root, elements } = parsed.data;
  if (Object.keys(elements).length !== result.clips.length + 5 + Number(Boolean(result.caption))) return null;
  const doc = elements[root];
  if (doc?.type !== "Results") return null;
  const categories = (doc.children || []).map((id) => elements[id]?.type);
  if (!["VideoResult", "Summary", "Timeline", "Decisions"].every((k) => categories.filter((v) => v === k).length === 1)) return null;
  if (categories.some((k) => !k || k === "Results" || k === "Clip") || categories.filter((k) => k === "Caption").length !== Number(Boolean(result.caption))) return null;
  const visited = new Set<string>();
  function check(id: string): boolean {
    const element = elements[id];
    if (!element || visited.has(id)) return false;
    visited.add(id);
    const component = schemas[element.type].safeParse(element.props);
    if (!component.success) return false;
    const children = element.children || [];
    if (element.type === "Timeline") {
      if (children.length !== result.clips.length) return false;
      if (!children.every((child, index) => {
        const expected = result.clips[index];
        const supplied = elements[child];
        return supplied?.type === "Clip" && supplied.props.name === expected.name &&
          supplied.props.inSeconds === expected.inSeconds && supplied.props.outSeconds === expected.outSeconds &&
          supplied.props.reason === expected.reason;
      })) return false;
    } else if (id !== root && children.length) return false;
    if (element.type === "Summary" && (element.props.title !== (result.title || "Your outfit edit") || element.props.summary !== result.summary)) return false;
    if (element.type === "Caption" && element.props.text !== result.caption) return false;
    if (element.type === "Decisions" && JSON.stringify(element.props.items) !== JSON.stringify(result.decisions)) return false;
    return children.every(check);
  }
  return check(root) && visited.size === Object.keys(elements).length ? parsed.data : null;
}
