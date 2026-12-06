import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { hashOf, type MediaVM } from "./media-vm";
import { validatedSource } from "./source-parts";

const exec = promisify(execFile);

/** A local directory as the media VM. `allowEgress` exists only when given (tests). */
export function localVM(dir: string, keep: boolean, allowEgress?: (hosts: string[]) => Promise<void>): MediaVM {
  return {
    kind: "local",
    ...(allowEgress && { allowEgress }),
    async run(program, args, onStdout) {
      if (!onStdout) return (await exec(program, args, { cwd: dir, timeout: 900_000, maxBuffer: 16 * 1024 * 1024 })).stdout;
      return streamLocal(program, args, dir, onStdout);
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
    const child = spawn(program, args, { cwd, timeout: 900_000, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      stdout += text;
      onStdout(text);
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      stderr = (stderr + text).slice(-4000);
    });
    child.on("error", reject);
    child.on("close", code =>
      code === 0 ? resolve(stdout) : reject(new Error(`${program} exited with code ${code}.${stderr && ` ${stderr.trim()}`}`)),
    );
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
