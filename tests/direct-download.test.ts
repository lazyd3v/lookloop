import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { planRanges, urlLifetimeMs } from "../lib/pipeline/direct-download";
import { stageClips, type MediaSource } from "../lib/pipeline/staging";
import { localVM } from "../lib/pipeline/vm/local";
import type { MediaVM } from "../lib/pipeline/vm/media-vm";
import { isRestrictedPolicy } from "../lib/pipeline/vm/sandbox";

const exec = promisify(execFile);
const SECRET = "sig-6f1d0c";

test("plans inclusive ranges that cover every byte exactly once", () => {
  assert.deepEqual(planRanges(10, 4), [
    [0, 3],
    [4, 7],
    [8, 9],
  ]);
  assert.deepEqual(planRanges(8, 4), [
    [0, 3],
    [4, 7],
  ]);
  assert.deepEqual(planRanges(3, 4), [[0, 2]]);
  const size = 906_028_093;
  const ranges = planRanges(size, 32 * 1024 ** 2);
  assert.equal(ranges.length, 28);
  assert.equal(
    ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0),
    size,
  );
  assert.throws(() => planRanges(0, 4));
});

test("URL lifetime grows with the batch and stays bounded", () => {
  assert.equal(urlLifetimeMs(0), 120_000);
  assert.equal(urlLifetimeMs(1_700_000_000), 120_000 + 170_000);
  assert.equal(urlLifetimeMs(100e9), 30 * 60_000);
});

test("accepts only no egress or an exact host list as a media sandbox policy", () => {
  assert.ok(isRestrictedPolicy("deny-all"));
  assert.ok(isRestrictedPolicy({ allow: ["abc.private.blob.vercel-storage.com"] }));
  assert.ok(isRestrictedPolicy({ allow: ["abc.private.blob.vercel-storage.com"], subnets: undefined }));
  assert.ok(!isRestrictedPolicy("allow-all"));
  assert.ok(!isRestrictedPolicy(undefined));
  assert.ok(!isRestrictedPolicy({ allow: ["*.vercel-storage.com"] }));
  assert.ok(!isRestrictedPolicy({ allow: { "abc.example": [] } }));
  assert.ok(!isRestrictedPolicy({ allow: ["abc.example"], subnets: { allow: ["0.0.0.0/0"] } }));
});

type Behavior = "ok" | "fail" | "short";

/** Serves files with Range support. `behavior` per file simulates CDN failures. */
async function rangeServer(files: Map<string, string>, behavior: Map<string, Behavior>) {
  const requests: { name: string; range?: string }[] = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://local");
    const name = url.pathname.slice(1);
    const file = files.get(name);
    requests.push({ name, range: req.headers.range });
    if (!file || url.searchParams.get("sig") !== SECRET) {
      res.writeHead(403).end();
      return;
    }
    const mode = behavior.get(name) ?? "ok";
    if (mode === "fail") {
      res.writeHead(500).end();
      return;
    }
    const size = (await stat(file)).size;
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    const first = match ? Number(match[1]) : 0;
    const last = match ? Math.min(Number(match[2]), size - 1) : size - 1;
    // "short" claims a full range but sends only half of it, with a matching length.
    const sent = mode === "short" ? Math.max(first, first + Math.floor((last - first) / 2)) : last;
    res.writeHead(match ? 206 : 200, {
      "content-length": String(sent - first + 1),
      ...(match && { "content-range": `bytes ${first}-${sent}/${size}` }),
    });
    createReadStream(file, { start: first, end: sent }).pipe(res);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port, requests };
}

const sha = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "lookloop-direct-"));
  const vmDir = join(dir, "vm");
  await mkdir(join(vmDir, "sources"), { recursive: true });
  const clips: MediaSource[] = [];
  const files = new Map<string, string>();
  for (const [i, seconds] of [3, 2].entries()) {
    const path = join(dir, `clip-${i}.mp4`);
    await exec("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=160x284:rate=30",
      "-t",
      String(seconds),
      "-c:v",
      "libx264",
      "-threads",
      "1",
      path,
    ]);
    files.set(`clip-${i}`, path);
    clips.push({ id: `c${i}`, name: `secret-name-${i}.mp4`, pathname: path, size: (await stat(path)).size });
  }
  return { dir, vmDir, clips, files };
}

async function stagedFiles(vmDir: string) {
  return (await readdir(join(vmDir, "sources"))).sort();
}

/** Runs `fn` while capturing console output, which must never contain a URL secret or file name. */
async function capture<T>(fn: () => Promise<T>) {
  const lines: string[] = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const key of ["log", "warn", "error"] as const)
    console[key] = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
  try {
    return { result: await fn(), lines };
  } finally {
    Object.assign(console, originals);
  }
}

test("stages originals by direct download, verifies them, and falls back per clip", async () => {
  const { dir, vmDir, clips, files } = await fixture();
  const behavior = new Map<string, Behavior>();
  const { server, port, requests } = await rangeServer(files, behavior);
  try {
    const hosts: string[][] = [];
    const vm = localVM(vmDir, true, async allow => {
      hosts.push(allow);
    });
    const relayed: string[] = [];
    const load = async (clip: { id: string; pathname: string }) => {
      relayed.push(clip.id);
      return createReadStream(clip.pathname);
    };
    const urlFor = (clip: MediaSource) =>
      `http://127.0.0.1:${port}/${[...files].find(([, path]) => path === clip.pathname)![0]}?sig=${SECRET}`;
    const direct = { presign: async (clip: MediaSource) => urlFor(clip), rangeBytes: 16 * 1024, connections: 4 };
    const logLines: string[] = [];
    const log = (stage: string, _ms: number, detail?: object) => {
      logLines.push(`${stage} ${JSON.stringify(detail ?? {})}`);
    };

    // 1. Both clips download directly in several ranges, byte for byte.
    const { result: first, lines } = await capture(() => stageClips(vm, clips, load, { direct, log }));
    assert.deepEqual(
      first.metadata.map(clip => clip.durationSec),
      [3, 2],
    );
    assert.deepEqual(relayed, [], "nothing went through the relay");
    assert.deepEqual(hosts, [["127.0.0.1"]], "egress is narrowed to the URL host");
    assert.ok(requests.filter(r => r.range).length > clips.length, "large clips use several range requests");
    for (const clip of clips) assert.equal(await sha(join(vmDir, first.paths.get(clip.id)!)), await sha(clip.pathname));
    assert.equal((await stagedFiles(vmDir)).length, 2, "no part or partial files remain");
    assert.ok(logLines.filter(line => line.startsWith("clip-staged") && line.includes('"via":"direct"')).length === 2);
    for (const line of [...lines, ...logLines]) {
      assert.ok(!line.includes(SECRET) && !line.includes("secret-name") && !line.includes("127.0.0.1:"), `log leaks: ${line}`);
    }

    // 2. Staged copies whose size matches are reused without any request.
    const before = requests.length;
    await stageClips(vm, clips, load, { direct, log });
    assert.equal(requests.length, before);

    // 3. A copy with the wrong size is downloaded again.
    await writeFile(join(vmDir, first.paths.get("c0")!), "truncated");
    await stageClips(vm, clips, load, { direct, log });
    assert.equal(await sha(join(vmDir, first.paths.get("c0")!)), await sha(clips[0]!.pathname));
    assert.deepEqual(relayed, []);

    // 4. A clip whose ranges fail, or come back short, is relayed; the other still downloads.
    for (const mode of ["fail", "short"] as const) {
      await rm(join(vmDir, "sources"), { recursive: true });
      await mkdir(join(vmDir, "sources"));
      behavior.set("clip-1", mode);
      relayed.length = 0;
      const staged = await stageClips(vm, clips, load, { direct, log });
      assert.deepEqual(relayed, ["c1"], `${mode}: only the failing clip is relayed`);
      for (const clip of clips) assert.equal(await sha(join(vmDir, staged.paths.get(clip.id)!)), await sha(clip.pathname));
      assert.equal((await stagedFiles(vmDir)).length, 2, `${mode}: failed parts are cleaned up`);
    }
    behavior.clear();

    // 5. If presigning fails, every clip is relayed.
    await rm(join(vmDir, "sources"), { recursive: true });
    await mkdir(join(vmDir, "sources"));
    relayed.length = 0;
    await stageClips(vm, clips, load, {
      direct: {
        ...direct,
        presign: async () => {
          throw new Error(`denied ${SECRET}`);
        },
      },
      log,
    });
    assert.deepEqual(relayed, ["c0", "c1"]);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("evicts least recently used originals before downloading", async () => {
  const { dir, vmDir, clips, files } = await fixture();
  const { server, port } = await rangeServer(files, new Map());
  try {
    const stale = join(vmDir, "sources", "0123456789abcdef0123456789abcdef.media");
    await writeFile(stale, "an original from an earlier edit");
    const calls: string[] = [];
    let lowDisk = true;
    const inner = localVM(vmDir, true, async () => {
      calls.push("allow-egress");
    });
    const vm: MediaVM = {
      ...inner,
      async run(program, args) {
        if (program === "df") {
          calls.push("df");
          // Report almost no free space until the stale original is gone.
          if (lowDisk) return "Filesystem 1024-blocks Used Available Capacity Mounted\n/dev/x 100 99 1 99% /\n";
        }
        if (program === "rm" && args.includes(stale.slice(vmDir.length + 1))) {
          calls.push("evict");
          lowDisk = false;
        }
        return inner.run(program, args);
      },
    };
    const direct = {
      presign: async (clip: MediaSource) => `http://127.0.0.1:${port}/${[...files].find(([, p]) => p === clip.pathname)![0]}?sig=${SECRET}`,
    };
    await stageClips(
      vm,
      clips,
      async () => {
        throw new Error("relay not expected");
      },
      { direct },
    );
    assert.ok(calls.indexOf("evict") >= 0 && calls.indexOf("evict") < calls.indexOf("allow-egress"), calls.join(","));
    await assert.rejects(stat(stale));
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
