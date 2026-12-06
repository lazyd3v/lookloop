import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { prepareAnalysis } from "../lib/pipeline/analysis-proxies";
import { stageClips, UnreadableClipError, type MediaSource } from "../lib/pipeline/staging";
import { localVM } from "../lib/pipeline/vm/local";
import { appendStderr, COMMAND_TIMEOUT_MS, CommandFailedError, CommandTimeoutError, type MediaVM } from "../lib/pipeline/vm/media-vm";
import { sandboxRunner } from "../lib/pipeline/vm/sandbox";

const exec = promisify(execFile);

/** A local VM in a fresh directory with one short staged-ready clip. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-robust-"));
  const vmDir = join(dir, "vm");
  await mkdir(join(vmDir, "sources"), { recursive: true });
  await mkdir(join(vmDir, "work"));
  const path = join(dir, "clip.mp4");
  await exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=64x64:rate=10", "-t", "1", "-c:v", "libx264", path]);
  const clip: MediaSource = { id: "a", name: "Clip A", pathname: path };
  const load = async () => createReadStream(path);
  return { dir, vm: localVM(vmDir, true), clip, load };
}

/** `vm` with `run` replaced for one program. */
const overrideRun = (vm: MediaVM, program: string, run: MediaVM["run"]): MediaVM => ({
  ...vm,
  run: (p, args, onStdout) => (p === program ? run(p, args, onStdout) : vm.run(p, args, onStdout)),
});

test("the local VM tells a non-zero exit apart from a command that could not run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-robust-vm-"));
  try {
    const vm = localVM(dir, true);
    for (const onStdout of [undefined, () => {}]) {
      await assert.rejects(
        vm.run("sh", ["-c", "echo bad input >&2; exit 3"], onStdout),
        error => error instanceof CommandFailedError && error.exitCode === 3 && error.message.includes("bad input"),
      );
    }
    for (const onStdout of [undefined, () => {}]) {
      // Also checks that a program that never started leaves no timer behind (the test would hang).
      await assert.rejects(vm.run("lookloop-no-such-program", [], onStdout), error => !(error instanceof CommandFailedError));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("staging reports an unreadable clip only when ffprobe rejects it", async () => {
  const { dir, vm, clip, load } = await fixture();
  try {
    const outage = new Error("sandbox connection reset");
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => {
          throw outage;
        }),
        [clip],
        load,
      ),
      error => error === outage,
      "a VM failure is passed on, not blamed on the clip",
    );
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => {
          throw new CommandFailedError("ffprobe", 1);
        }),
        [clip],
        load,
      ),
      error => error instanceof UnreadableClipError && error.message.includes(clip.name),
    );
    await assert.rejects(
      stageClips(
        overrideRun(vm, "ffprobe", async () => "not json"),
        [clip],
        load,
      ),
      UnreadableClipError,
    );
    assert.equal((await stageClips(vm, [clip], load)).metadata[0]?.durationSec, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("analysis proxies blame the clip only for an ffmpeg rejection, and survive a failed cleanup", async () => {
  const { dir, vm, clip, load } = await fixture();
  try {
    const staged = await stageClips(vm, [clip], load);
    const firstPart = async (on: MediaVM) => {
      const [prepared] = prepareAnalysis(on, staged, "work");
      assert.ok(prepared);
      for await (const part of prepared.analysisParts()) return part;
      throw new Error("no part");
    };

    // The proxy was made and read: a failing `rm` must not throw it away.
    const part = await firstPart(
      overrideRun(vm, "rm", async () => {
        throw new Error("sandbox connection reset");
      }),
    );
    assert.ok(part.video.length > 0);

    const readFailure = new Error("sandbox read timed out");
    await assert.rejects(
      firstPart({
        ...vm,
        read: async () => {
          throw readFailure;
        },
      }),
      error => error === readFailure,
    );
    const outage = new Error("sandbox connection reset");
    await assert.rejects(
      firstPart(
        overrideRun(vm, "ffmpeg", async () => {
          throw outage;
        }),
      ),
      error => error === outage,
    );
    await assert.rejects(
      firstPart(
        overrideRun(vm, "ffmpeg", async () => {
          throw new CommandFailedError("ffmpeg", 1);
        }),
      ),
      UnreadableClipError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** Rejects once `signal` aborts, like the SDK's requests do. */
const untilAborted = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

/** A finished command as `@vercel/sandbox` returns it, after `delayMs`. */
const finishedAfter = (delayMs: number, exitCode: number, stdout = "", stderr = "") =>
  new Promise(resolve => setTimeout(() => resolve({ exitCode, stdout: async () => stdout, stderr: async () => stderr }), delayMs));

test("sandbox commands get a time limit, and one the sandbox killed is a timeout, not a failed command", async () => {
  const calls: { timeoutMs?: number }[] = [];
  const results = [finishedAfter(0, 0, "ok"), finishedAfter(0, 1), finishedAfter(40, 137)];
  const run = sandboxRunner({
    runCommand: (async (params: { timeoutMs?: number }) => {
      calls.push(params);
      return results.shift();
    }) as never,
  });
  assert.equal(await run("ffprobe", []), "ok");
  assert.equal(calls[0]?.timeoutMs, COMMAND_TIMEOUT_MS, "every command carries the shared limit");
  await assert.rejects(run("ffprobe", [], false, 5_000), error => error instanceof CommandFailedError && error.exitCode === 1);
  assert.equal(calls[1]?.timeoutMs, 5_000);
  // Killed by the sandbox at its limit (SIGKILL, exit 137): a VM problem, not a bad clip.
  await assert.rejects(run("ffprobe", [], false, 20), CommandTimeoutError);
});

test("a sandbox command whose result never arrives is killed and reported as a timeout", async () => {
  const kills: unknown[] = [];
  const running = (signal: AbortSignal) => ({
    kill: async (signal: unknown) => {
      kills.push(signal);
    },
    logs: () => ({ [Symbol.asyncIterator]: () => ({ next: () => untilAborted(signal) }) }),
    wait: () => untilAborted(signal),
  });
  const run = sandboxRunner({
    runCommand: (async (params: { detached?: boolean; signal: AbortSignal; onStart?: (command: unknown) => void }) => {
      const command = running(params.signal);
      if (params.detached) return command;
      params.onStart?.(command);
      return untilAborted(params.signal);
    }) as never,
  });
  // Streaming (detached) and waited-for commands alike.
  await assert.rejects(
    run("ffmpeg", [], false, 20, () => {}),
    CommandTimeoutError,
  );
  await assert.rejects(run("ffmpeg", [], false, 20), CommandTimeoutError);
  assert.deepEqual(kills, ["SIGKILL", "SIGKILL"]);
});

const SECRET = "sig-6f1d0c";
const presigned = `https://store.private.blob.vercel-storage.com/clips/a.mp4?x-vercel-signature=${SECRET}`;

test("a failed sandbox command reports its exit code and the end of its stderr, without URLs", async () => {
  const stderr = `curl: (22) ${presigned} returned 403\n[mov] sources/abc.media: Invalid data found when processing input\n`;
  const run = sandboxRunner({
    runCommand: (async (params: { detached?: boolean }) =>
      params.detached
        ? {
            async *logs() {
              yield { stream: "stdout", data: "out_time_us=0\n" };
              yield { stream: "stderr", data: stderr };
            },
            wait: async () => ({ exitCode: 1 }),
          }
        : { exitCode: 2, stdout: async () => "", stderr: async () => stderr }) as never,
  });
  for (const [onStdout, code] of [
    [() => {}, 1],
    [undefined, 2],
  ] as const) {
    await assert.rejects(run("ffmpeg", [], false, undefined, onStdout), error => {
      assert.ok(error instanceof CommandFailedError);
      assert.equal(error.exitCode, code);
      assert.match(error.message, new RegExp(`^Sandbox ffmpeg exited with code ${code}\\.`));
      assert.match(error.message, /Invalid data found when processing input$/);
      assert.match(error.message, /\[url\] returned 403/);
      assert.ok(!error.message.includes(SECRET), error.message);
      return true;
    });
  }
});

test("stderr kept from a long stream never leaves part of a URL behind", () => {
  // The kept stderr (8000 chars) is cut in the middle of a presigned URL, and
  // the rest is other URLs, so little is left once they are redacted.
  const head = `${"x".repeat(100)} ${presigned} `;
  const cutAt = 101 + Math.floor(presigned.length / 2);
  const restLength = cutAt + 8000 - head.length;
  const urls = Array.from({ length: Math.floor(restLength / 95) }, (_, i) => `https://h/${String(i).padStart(84, "p")} `);
  const chunks = [head, ...urls, "z".repeat(restLength - urls.length * 95)];
  assert.equal(chunks.join("").length - 8000, cutAt, "the cut falls inside the presigned URL");
  let kept = "";
  for (const chunk of chunks) kept = appendStderr(kept, chunk);
  assert.ok(kept.length <= 8000);
  const { message } = new CommandFailedError("curl", 22, kept);
  assert.ok(!message.includes(SECRET) && !message.includes("signature"), message);
  assert.ok(message.length < 2100);
});

test("an unreadable df stops eviction and is logged; clips of unknown size are counted", async () => {
  const { dir, vm, clip, load } = await fixture();
  const sources = join(dir, "vm", "sources");
  const lowDisk = "Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/x 100 99 1 99% /\n";
  try {
    const sized = { ...clip, size: (await stat(clip.pathname)).size };
    const stale = ["a", "b", "c"].map(name => `${name.repeat(32)}.media`);
    const resetStale = async () => {
      for (const [i, name] of stale.entries()) {
        await writeFile(join(sources, name), "an original from an earlier edit");
        await utimes(join(sources, name), 1_000 + i, 1_000 + i);
      }
    };
    const run = async (dfOutputs: string[]) => {
      for (const name of await readdir(sources)) await rm(join(sources, name));
      await resetStale();
      const lines: string[] = [];
      const log = (stage: string, _ms: number, detail?: object) => {
        lines.push(`${stage} ${JSON.stringify(detail)}`);
      };
      const fake = overrideRun(vm, "df", async () => dfOutputs.shift() ?? "");
      await stageClips(fake, [sized], load, { log });
      const left = (await readdir(sources)).filter(name => stale.includes(name));
      return { lines: lines.filter(line => line.startsWith("disk")), left };
    };

    // df reads fine and shows room: nothing is evicted.
    const roomy = lowDisk.replace(" 1 99%", ` ${100 * 1024 ** 2} 1%`);
    assert.deepEqual(await run([roomy]), {
      lines: [`disk-room ${JSON.stringify({ needed: sized.size + 4 * 1024 ** 3, free: 100 * 1024 ** 3, evicted: 0, unsized: 0 })}`],
      left: stale,
    });
    // df output can't be read: the run goes on, nothing is evicted, and the log says so.
    const unreadable = await run(["df: unexpected output"]);
    assert.deepEqual(unreadable.left, stale);
    assert.match(unreadable.lines.join(), /^disk-check-unreadable .*"evicted":0/);
    // Low disk, then unreadable after one eviction: eviction stops there instead of emptying the disk.
    const midway = await run([lowDisk, "garbage"]);
    assert.deepEqual(midway.left, stale.slice(1), "only the oldest was evicted");
    assert.match(midway.lines.join(), /^disk-check-unreadable .*"evicted":1/);

    // A clip without a known size is counted, not silently ignored.
    const lines: string[] = [];
    await rm(join(sources, (await readdir(sources)).find(name => !stale.includes(name)) ?? "missing"), { force: true });
    await stageClips(
      overrideRun(vm, "df", async () => roomy),
      [clip],
      load,
      {
        log: (stage, _ms, detail) => lines.push(`${stage} ${JSON.stringify(detail)}`),
      },
    );
    assert.match(lines.find(line => line.startsWith("disk-room")) ?? "", /"unsized":1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
