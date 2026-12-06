import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { COMMAND_TIMEOUT_MS, CommandFailedError, CommandTimeoutError, hashOf, type MediaVM } from "./media-vm";
import { validatedSource } from "./source-parts";

const exec = promisify(execFile);

/** A local directory as the media VM. `allowEgress` exists only when given (tests). */
export function localVM(dir: string, keep: boolean, allowEgress?: (hosts: string[]) => Promise<void>): MediaVM {
  return {
    kind: "local",
    ...(allowEgress && { allowEgress }),
    async run(program, args, onStdout) {
      if (onStdout) return streamLocal(program, args, dir, onStdout);
      try {
        return (await exec(program, args, { cwd: dir, timeout: COMMAND_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }))
          .stdout;
      } catch (error) {
        // A numeric code means the program ran and exited non-zero. A string code
        // (ENOENT, output too large) or a kill signal means it could not finish.
        const { code, stderr, killed } = error as { code?: unknown; stderr?: unknown; killed?: boolean };
        if (typeof code === "number") throw new CommandFailedError(program, code, typeof stderr === "string" ? stderr.slice(-4000) : "");
        if (killed && code == null) throw new CommandTimeoutError(program, COMMAND_TIMEOUT_MS);
        throw error;
      }
    },
    read: file => readFile(join(dir, file)),
    write: (file, data) => writeFile(join(dir, file), data),
    async writeSource(file, source) {
      const temp = join(dir, `${file}.partial-${randomUUID()}`);
      try {
        await pipeline(Readable.from(validatedSource(source)), createWriteStream(temp, { flags: "wx" }));
        await rename(temp, join(dir, file));
      } finally {
        await rm(temp, { force: true });
      }
    },
    release: keep ? async () => {} : () => rm(dir, { force: true, recursive: true }),
  };
}

/** Runs a local program and passes its stdout on as it arrives. */
function streamLocal(program: string, args: string[], cwd: string, onStdout: (text: string) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    // Not spawn's own `timeout`: its timer outlives a program that fails to start.
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, COMMAND_TIMEOUT_MS);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      onStdout(text);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-4000);
    });
    child.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new CommandTimeoutError(program, COMMAND_TIMEOUT_MS));
      else if (code === 0) resolve(stdout);
      else if (code !== null) reject(new CommandFailedError(program, code, stderr));
      else reject(new Error(`${program} was stopped by ${signal}.`));
    });
  });
}

/**
 * The local half of `openMediaVM`. With a `workspace` key, the same directory
 * is reused across operations; otherwise a temporary one is removed on release.
 */
export async function openLocalVM(workspace?: string): Promise<MediaVM> {
  if (process.env.VERCEL) throw new Error("Local media execution is disabled on Vercel.");
  if (workspace) {
    const dir = join(tmpdir(), "lookloop-media", hashOf(workspace).slice(0, 32));
    await mkdir(dir, { recursive: true });
    return localVM(dir, true);
  }
  return localVM(await mkdtemp(join(tmpdir(), "lookloop-")), false);
}
