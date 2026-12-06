// Vercel Sandbox as the media VM: setup, the network policy that keeps private
// inputs from leaving it, and the per-project warm sandbox. Review together.
import { randomUUID } from "node:crypto";
import type { Command, CommandFinished } from "@vercel/sandbox";
import {
  appendStderr,
  COMMAND_TIMEOUT_MS,
  CommandFailedError,
  CommandTimeoutError,
  hashOf,
  OVERLAY_FONT,
  stderrTail,
  type MediaVM,
} from "./media-vm";
import { stageSourceParts } from "./source-parts";

// Only needed for local experimentation or deployments without a prepared image.
// Limit individual HTTP requests as well as the full apt command.
const APT_LIMITS = [
  "-o",
  "Acquire::Retries=0",
  "-o",
  "Acquire::http::Timeout=8",
  "-o",
  "Acquire::https::Timeout=8",
  "-o",
  "Acquire::ForceIPv4=true",
];

class MediaSetupError extends Error {
  constructor(cause: unknown) {
    super("The video processor could not initialize.", { cause });
    this.name = "MediaSetupError";
  }
}

// A project's sandbox keeps running this long after its last use, so the next
// analysis or render starts at once.
const KEEP_WARM_MS = 10 * 60_000;
// When it stops, its disk (the staged originals) is saved, and kept this long
// after its last use. Storing it costs less than downloading the originals
// from Blob again, as long as the creator comes back within a few weeks.
const KEEP_DISK_MS = 7 * 24 * 60 * 60_000;
const KEEP_ALIVE_INTERVAL_MS = 60_000;
// Bump to stop reusing sandboxes created with an older layout or settings.
const WARM_LAYOUT_VERSION = "v2";

type SandboxInstance = InstanceType<typeof import("@vercel/sandbox").Sandbox>;
type RunInSandbox = (
  program: string,
  args: string[],
  sudo?: boolean,
  timeoutMs?: number,
  onStdout?: (text: string) => void,
) => Promise<string>;

/**
 * Runs commands in `sandbox`. The sandbox itself kills a command with SIGKILL
 * once it has run for `timeoutMs` (the SDK's `timeoutMs`, enforced at exec
 * time even if this process is gone). If its result still hasn't arrived a
 * little later, the command is killed from here and the call gives up.
 */
export function sandboxRunner(sandbox: Pick<SandboxInstance, "runCommand">): RunInSandbox {
  return async (program, args, sudo = false, timeoutMs = COMMAND_TIMEOUT_MS, onStdout) => {
    const signal = AbortSignal.timeout(timeoutMs + Math.min(timeoutMs, 30_000));
    const params = {
      cmd: program,
      args,
      sudo,
      timeoutMs,
      signal,
      ...(sudo && { env: { DEBIAN_FRONTEND: "noninteractive" } }),
    };
    const started = performance.now();
    let command: Command | undefined;
    let stdout = "";
    let stderr = "";
    let exitCode: number;
    let finished: CommandFinished | undefined;
    try {
      if (onStdout) {
        // Detached, so output can be read while the command runs.
        const running = await sandbox.runCommand({ ...params, detached: true });
        command = running;
        for await (const line of running.logs({ signal })) {
          if (line.stream === "stdout") {
            stdout += line.data;
            onStdout(line.data);
          } else stderr = appendStderr(stderr, line.data);
        }
        exitCode = (await running.wait({ signal })).exitCode;
      } else {
        finished = await sandbox.runCommand({
          ...params,
          onStart: running => {
            command = running;
          },
        });
        exitCode = finished.exitCode;
        if (exitCode === 0) stdout = await finished.stdout();
      }
    } catch (cause) {
      if (!signal.aborted) throw cause;
      await command?.kill("SIGKILL", { abortSignal: AbortSignal.timeout(10_000) }).catch(() => undefined);
      throw new CommandTimeoutError(`Sandbox ${program}`, timeoutMs);
    }
    if (exitCode === 0) return stdout;
    if (performance.now() - started >= timeoutMs) throw new CommandTimeoutError(`Sandbox ${program}`, timeoutMs);
    if (finished) stderr = await finished.stderr().catch(() => "");
    if (program === "apt-get") console.error("LookLoop FFmpeg installation:", stderrTail(stderr).slice(-700));
    throw new CommandFailedError(`Sandbox ${program}`, exitCode, stderr);
  };
}

const checkTools = (run: RunInSandbox) =>
  Promise.all([
    run("ffmpeg", ["-version"], false, 5_000),
    run("ffprobe", ["-version"], false, 5_000),
    run("test", ["-r", OVERLAY_FONT], false, 5_000),
  ]);

type SandboxPolicy = SandboxInstance["networkPolicy"];
/**
 * The only policies LookLoop leaves on a media sandbox: no egress, or a plain
 * list of exact hosts (the Blob store, set for direct downloads). No wildcards,
 * subnets or per-host rules.
 */
export function isRestrictedPolicy(policy: SandboxPolicy | unknown): boolean {
  if (policy === "deny-all") return true;
  if (!policy || typeof policy !== "object") return false;
  const entries = Object.entries(policy).filter(([, value]) => value !== undefined);
  const allow = (policy as { allow?: unknown }).allow;
  return (
    entries.length === 1 &&
    entries[0]?.[0] === "allow" &&
    Array.isArray(allow) &&
    allow.every(host => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))
  );
}

function sandboxVM(sandbox: SandboxInstance, run: RunInSandbox, release: () => Promise<void>, kind: "warm" | "one-shot"): MediaVM {
  return {
    kind,
    run: (program, args, onStdout) => run(program, args, false, undefined, onStdout),
    async allowEgress(hosts) {
      const allow = [...new Set(hosts)].sort();
      if (!allow.length || !allow.every(host => /^[a-z0-9.-]+$/i.test(host))) throw new Error("Invalid egress host.");
      const current = sandbox.networkPolicy as { allow?: unknown } | string | undefined;
      const currentAllow = typeof current === "object" && Array.isArray(current.allow) ? [...current.allow].sort() : undefined;
      if (isRestrictedPolicy(current) && JSON.stringify(currentAllow) === JSON.stringify(allow)) return;
      await sandbox.update({ networkPolicy: { allow } }, { signal: AbortSignal.timeout(10_000) });
    },
    async read(file) {
      const data = await sandbox.readFileToBuffer({ path: file });
      if (!data) throw new Error(`Sandbox did not generate ${file}.`);
      return data;
    },
    async write(file, data) {
      await sandbox.writeFiles([{ path: file, content: data }]);
    },
    async writeSource(file, source) {
      const temp = `${file}.partial-${randomUUID()}`;
      const parts = await stageSourceParts(temp, source, (path, content) =>
        sandbox.writeFiles([{ path, content }], { signal: AbortSignal.timeout(45_000) }),
      );
      // The names are fixed by LookLoop, not source filenames. Positional args
      // (no interpolation) keep assembly safe even if the name rules change.
      // The rename publishes the file only once it is complete.
      await run(
        "sh",
        [
          "-ec",
          'out="$1"; final="$2"; shift 2; cat -- "$@" > "$out"; rm -- "$@"; mv -f -- "$out" "$final"',
          "assemble",
          temp,
          file,
          ...parts,
        ],
        false,
        300_000,
      );
    },
    release,
  };
}

/**
 * A fresh sandbox for a single operation, stopped when it ends. It starts
 * with no egress; direct downloads later allow only the Blob store's host.
 */
async function oneShotSandbox(snapshotId: string | undefined): Promise<MediaVM> {
  const { APIError, Sandbox } = await import("@vercel/sandbox");
  const vmOptions = {
    persistent: false,
    // 4K sources are decode-bound. The Sandbox API currently rejects more than
    // 4 vCPUs for this team (400 `resources.vcpus` should be <= 4).
    resources: { vcpus: 4 },
    // Outlive the reel route's 1800s maxDuration; stop() still ends it early.
    timeout: 1_810_000,
  } as const;
  // A prepared snapshot boots with no egress, even during verification.
  let fromSnapshot = false;
  const sandbox = await (async () => {
    if (snapshotId) {
      try {
        const vm = await Sandbox.create({
          ...vmOptions,
          signal: AbortSignal.timeout(25_000),
          networkPolicy: "deny-all",
          source: { type: "snapshot", snapshotId },
        });
        fromSnapshot = true;
        return vm;
      } catch (cause) {
        if (!(cause instanceof APIError) || ![404, 410].includes(cause.response.status)) throw cause;
        console.warn("LookLoop media snapshot is unavailable; falling back to bounded HTTPS setup.");
      }
    }
    return Sandbox.create({ ...vmOptions, signal: AbortSignal.timeout(25_000), networkPolicy: "allow-all" });
  })().catch((cause: unknown) => {
    throw new MediaSetupError(cause);
  });
  const run = sandboxRunner(sandbox);
  try {
    if (fromSnapshot) {
      // Fail closed rather than attempting package installation against private inputs.
      await checkTools(run);
    } else {
      try {
        await checkTools(run);
      } catch {
        // On the Vercel Ubuntu image, HTTPS reaches the official mirrors reliably;
        // HTTP was observed to hang. Leave other repositories and trust unchanged.
        await run(
          "sed",
          [
            "-i",
            "-E",
            "s#http://((archive|security)\\.ubuntu\\.com/ubuntu/?)([[:space:]]|$)#https://\\1\\3#g",
            "/etc/apt/sources.list.d/ubuntu.sources",
          ],
          true,
          5_000,
        );
        await run("apt-get", [...APT_LIMITS, "-o", "APT::Update::Error-Mode=any", "update", "-qq"], true, 55_000);
        await run(
          "apt-get",
          [...APT_LIMITS, "install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"],
          true,
          65_000,
        );
        await checkTools(run);
      }
      await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
    }
  } catch (cause) {
    await sandbox.stop({ signal: AbortSignal.timeout(8_000) }).catch(() => undefined);
    throw new MediaSetupError(cause);
  }
  return sandboxVM(
    sandbox,
    run,
    async () => {
      await sandbox.stop();
    },
    "one-shot",
  );
}

/**
 * The project's named sandbox, booted from the FFmpeg snapshot with no
 * egress. Direct downloads later allow only the Blob store's host, and that
 * stays the only reachable destination. It outlives each operation by
 * KEEP_WARM_MS, then stops and saves its disk. Its next command resumes it
 * with the disk as it was, for up to KEEP_DISK_MS; after that it starts again
 * from the FFmpeg snapshot with an empty disk, so callers re-check staged files.
 */
async function warmSandbox(workspace: string, snapshotId: string): Promise<MediaVM> {
  const { Sandbox } = await import("@vercel/sandbox");
  const name = `lookloop-${hashOf(`${WARM_LAYOUT_VERSION}\0${snapshotId}\0${workspace}`).slice(0, 32)}`;
  const signal = () => AbortSignal.timeout(25_000);
  let sandbox: SandboxInstance;
  try {
    sandbox = await Sandbox.getOrCreate({
      name,
      persistent: true,
      snapshotExpiration: KEEP_DISK_MS,
      keepLastSnapshots: { count: 1 },
      resources: { vcpus: 4 },
      timeout: KEEP_WARM_MS,
      networkPolicy: "deny-all",
      source: { type: "snapshot", snapshotId },
      signal: signal(),
    });
  } catch {
    // Another worker may have created it between our lookup and create.
    sandbox = await Sandbox.get({ name, signal: signal() });
  }
  // Inputs are private: egress may only be none or the Blob store's host.
  // Anything else (e.g. from an older version) is reset to none.
  if (!isRestrictedPolicy(sandbox.networkPolicy)) {
    await sandbox.update({ networkPolicy: "deny-all" }, { signal: AbortSignal.timeout(10_000) });
  }
  const run = sandboxRunner(sandbox);
  // Also resumes a stopped sandbox. Fail closed if the snapshot lacks the tools.
  await checkTools(run);

  // Read the expiry fresh: a resumed session restarts its timeout.
  const keepAlive = async () => {
    const current = await Sandbox.get({ name, signal: AbortSignal.timeout(10_000) });
    const expiresAt = current.expiresAt?.getTime();
    if (current.status !== "running" || expiresAt === undefined) return;
    const remaining = expiresAt - Date.now();
    if (remaining < KEEP_WARM_MS - KEEP_ALIVE_INTERVAL_MS) {
      await current.extendTimeout(Math.ceil((KEEP_WARM_MS - remaining) / 1000) * 1000, { signal: AbortSignal.timeout(10_000) });
    }
  };
  try {
    await keepAlive();
  } catch (cause) {
    // Most likely the plan's maximum sandbox lifetime. Start a fresh session
    // (same disk, full timeout) rather than risk it ending mid-operation.
    console.warn("LookLoop could not extend the warm sandbox; restarting it.", cause instanceof Error ? cause.message.slice(0, 200) : "");
    await sandbox.stop({ signal: AbortSignal.timeout(15_000) });
    await checkTools(run);
  }
  const timer = setInterval(() => {
    keepAlive().catch(() => undefined);
  }, KEEP_ALIVE_INTERVAL_MS);
  timer.unref?.();
  return sandboxVM(
    sandbox,
    run,
    async () => {
      clearInterval(timer);
      // Restart the idle window from the end of this operation.
      await keepAlive().catch(() => undefined);
    },
    "warm",
  );
}

/**
 * The sandbox half of `openMediaVM`: the project's warm sandbox when a
 * `workspace` key and the FFmpeg snapshot are set, otherwise a one-shot one.
 */
export async function openSandboxVM(workspace?: string): Promise<MediaVM> {
  const snapshotId = process.env.LOOKLOOP_FFMPEG_SNAPSHOT?.trim();
  if (workspace && snapshotId) {
    try {
      return await warmSandbox(workspace, snapshotId);
    } catch (cause) {
      console.warn(
        "LookLoop warm media sandbox is unavailable; using a one-shot sandbox.",
        cause instanceof Error ? cause.message.replace(/https?:\/\/\S+/gi, "[url]").slice(0, 300) : "",
      );
    }
  }
  return oneShotSandbox(snapshotId);
}
