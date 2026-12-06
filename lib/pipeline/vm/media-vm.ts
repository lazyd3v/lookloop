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

/**
 * How long one command may run in any VM before it is killed: generous for a
 * single ffmpeg step, and well inside the 1800 s route limit.
 */
export const COMMAND_TIMEOUT_MS = 900_000;

/** The command ran past its time limit and was killed. A VM problem, not a bad input. */
export class CommandTimeoutError extends Error {
  constructor(program: string, timeoutMs: number) {
    super(`${program} did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped.`);
    this.name = "CommandTimeoutError";
  }
}

// Stderr kept while a command runs (bounds memory), and the part shown in an error.
const STDERR_KEEP_CHARS = 8000;
const STDERR_SHOWN_CHARS = 2000;

/** Appends streamed stderr, keeping only the end. */
export function appendStderr(kept: string, text: string) {
  const all = kept + text;
  // Drop the cut first word: it may be the end of a URL whose scheme was cut off.
  return all.length <= STDERR_KEEP_CHARS ? all : all.slice(-STDERR_KEEP_CHARS).replace(/^\S*/, "");
}

/**
 * The last part of a command's stderr, safe to put in an error or a log: URLs
 * (presigned ones carry their signature in the query) become `[url]`.
 * Redacts before cutting, so a cut can't leave the tail of a URL behind.
 */
export const stderrTail = (stderr: string) =>
  stderr
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]")
    .trim()
    .slice(-STDERR_SHOWN_CHARS);

/**
 * The command ran and exited with a non-zero code. Every other failure of
 * `run` (the VM unreachable, the program missing) is some other error, so
 * callers can tell a rejected input from a broken VM.
 */
export class CommandFailedError extends Error {
  constructor(
    program: string,
    readonly exitCode: number,
    stderr = "",
  ) {
    const tail = stderrTail(stderr);
    super(`${program} exited with code ${exitCode}.${tail && ` ${tail}`}`);
    this.name = "CommandFailedError";
  }
}

export type MediaMode = "sandbox" | "local";

export const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");
