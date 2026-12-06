// The contract every media VM (local directory or Vercel Sandbox) fulfils,
// and the few constants and helpers shared by the VMs and the media steps.
import { createHash } from "node:crypto";

export const OVERLAY_FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

export type MediaVM = {
  /** For timing logs: a project's reused sandbox, a single-use sandbox, or a local directory. */
  kind: "warm" | "one-shot" | "local";
  /** Returns stdout; `onStdout` also receives it as it arrives. */
  run: (program: string, args: string[], onStdout?: (text: string) => void) => Promise<string>;
  read: (file: string) => Promise<Buffer>;
  write: (file: string, data: Buffer) => Promise<void>;
  /** Creates `file` atomically: it exists only once the whole source is written. */
  writeSource: (file: string, source: ClipStream) => Promise<void>;
  /** Ends this use of the VM: stops a one-shot VM, keeps a project's warm VM alive. */
  release: () => Promise<void>;
  /**
   * Restricts egress to exactly these hosts so the VM can download originals
   * itself. Absent where direct downloads are unsupported (local mode).
   */
  allowEgress?: (hosts: string[]) => Promise<void>;
};
export type ClipStream = AsyncIterable<Uint8Array>;
export type MediaMode = "sandbox" | "local";

export const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");
