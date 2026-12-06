import { randomUUID } from "node:crypto";
import type { MediaProgress } from "./media";
import type { SourceClip } from "./plan";
import { mbPerSecond, noStageLog, type StageLog } from "./timing";
import type { MediaVM } from "./vm/media-vm";

/**
 * Lets the media VM download originals itself instead of having the server
 * relay the bytes. `presign` returns a short-lived, read-only URL for exactly
 * one stored original. URLs are passed to the VM as command arguments only
 * and are never logged.
 */
export type DirectSource = {
  presign: (clip: SourceClip, validForMs: number) => Promise<string>;
  /** Bytes per range request. Tests use small ranges. */
  rangeBytes?: number;
  /** Range requests in flight across all clips. */
  connections?: number;
};

/** A clip to download: its upload size and the path it must end up at. */
export type DirectItem = { clip: SourceClip & { size: number }; index: number; path: string };

// Measured in a 4-vCPU sandbox on a 906 MB blob: one stream reaches about
// 60 MB/s; 16 parallel ranges reach about 260 MB/s. Ranges are small enough
// to keep all connections busy across several clips at once.
const DEFAULT_RANGE_BYTES = 32 * 1024 ** 2;
const DEFAULT_CONNECTIONS = 16;

/** Inclusive byte ranges covering `size` bytes in `rangeBytes` steps. */
export function planRanges(size: number, rangeBytes: number): [number, number][] {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("A positive size is required.");
  if (!Number.isSafeInteger(rangeBytes) || rangeBytes <= 0) throw new Error("A positive range size is required.");
  const ranges: [number, number][] = [];
  for (let first = 0; first < size; first += rangeBytes) ranges.push([first, Math.min(size, first + rangeBytes) - 1]);
  return ranges;
}

/**
 * How long presigned URLs stay valid: two minutes plus the batch at a
 * pessimistic 10 MB/s, capped at 30 minutes. A request must start before
 * expiry; ranges queued behind others start later, so this covers the batch.
 */
export function urlLifetimeMs(totalBytes: number): number {
  return Math.min(30 * 60_000, 2 * 60_000 + Math.ceil(totalBytes / 10_000_000) * 1000);
}

/**
 * Fetches ranges with a fixed pool of curl processes. Arguments after the pool
 * size come in fours: URL, part file, first byte, last byte. They reach curl
 * as arguments, never as shell text. A failed range removes its part file.
 * Always exits 0; callers verify every part's size instead.
 */
const FETCH_RANGES = `pool="$1"; shift
printf '%s\\0' "$@" | xargs -0 -n 4 -P "$pool" sh -c '
curl -fsS --connect-timeout 15 --speed-limit 1048576 --speed-time 30 \\
  --retry 2 --retry-delay 1 --retry-all-errors -r "$3-$4" -o "$2" "$1" 2>/dev/null || rm -f -- "$2"
' fetch-range
exit 0`;

/**
 * Joins parts in order into a temporary file, checks its size, and only then
 * renames it to the staged path, so a partial download never looks staged.
 */
const ASSEMBLE = `set -e
out="$1"; final="$2"; size="$3"; shift 3
: > "$out"
for part in "$@"; do cat -- "$part" >> "$out"; rm -f -- "$part"; done
if [ "$(wc -c < "$out" | tr -d ' ')" -ne "$size" ]; then rm -f -- "$out"; exit 1; fi
mv -f -- "$out" "$final"`;

/** Sizes of files in the VM, -1 for missing. `touch` marks found ones as recently used. */
export async function fileSizes(vm: Pick<MediaVM, "run">, paths: string[], touch = false): Promise<number[]> {
  if (!paths.length) return [];
  const out = await vm.run("sh", [
    "-c",
    `for f in "$@"; do if [ -f "$f" ]; then wc -c < "$f" | tr -d " "; ${touch ? 'touch -c -- "$f"; ' : ""}else echo -1; fi; done`,
    "sizes",
    ...paths,
  ]);
  const sizes = out.trim().split("\n").map(Number);
  if (sizes.length !== paths.length || sizes.some(n => !Number.isFinite(n))) throw new Error("Could not inspect staged files.");
  return sizes;
}

type Range = { item: DirectItem; part: string; first: number; last: number; url: string };

async function fetchRanges(vm: MediaVM, ranges: Range[], connections: number): Promise<Range[]> {
  if (!ranges.length) return [];
  try {
    await vm.run("sh", [
      "-c",
      FETCH_RANGES,
      "fetch-ranges",
      String(connections),
      ...ranges.flatMap(({ url, part, first, last }) => [url, part, String(first), String(last)]),
    ]);
  } catch {
    // The VM's error text can echo the arguments, which hold presigned URLs. Drop it;
    // the size check below decides which ranges are missing.
  }
  const sizes = await fileSizes(
    vm,
    ranges.map(range => range.part),
  );
  return ranges.filter((range, i) => sizes[i] !== range.last - range.first + 1);
}

/**
 * Downloads originals straight into the VM over parallel range requests.
 * Narrows the VM's egress to the Blob host(s) the URLs point at. Returns the
 * items it could not stage, which the caller copies through the relay.
 */
export async function downloadDirect(
  vm: MediaVM,
  items: DirectItem[],
  direct: DirectSource,
  { progress = () => {}, log = noStageLog }: { progress?: MediaProgress; log?: StageLog } = {},
): Promise<DirectItem[]> {
  if (!items.length) return [];
  if (!vm.allowEgress) return items;
  const start = performance.now();
  const totalBytes = items.reduce((sum, { clip }) => sum + clip.size, 0);
  const lifetime = urlLifetimeMs(totalBytes);
  const presigned = await Promise.all(
    items.map(item =>
      direct.presign(item.clip, lifetime).then(
        href => ({ item, url: URL.parse(href) }),
        () => ({ item, url: null }),
      ),
    ),
  );
  const relay: DirectItem[] = [];
  const ready: { item: DirectItem; url: string; host: string }[] = [];
  for (const { item, url } of presigned) {
    if (url && (url.protocol === "https:" || url.protocol === "http:")) ready.push({ item, url: url.href, host: url.hostname });
    else relay.push(item);
  }
  const hosts = [...new Set(ready.map(({ host }) => host))];
  log("presign", performance.now() - start, { clips: items.length, failed: relay.length, hosts: hosts.length });
  if (!ready.length) return relay;
  try {
    const policyStart = performance.now();
    await vm.allowEgress(hosts);
    log("egress-allow", performance.now() - policyStart, { hosts: hosts.length });
  } catch {
    log("egress-allow-failed", performance.now() - start);
    return items;
  }

  progress(`Downloading ${ready.length === 1 ? "the clip" : `${ready.length} clips`} into the editor`);
  const downloadStart = performance.now();
  const rangeBytes = direct.rangeBytes ?? DEFAULT_RANGE_BYTES;
  const connections = direct.connections ?? DEFAULT_CONNECTIONS;
  const downloads = ready.map(({ item, url }) => ({ item, url, temp: `${item.path}.partial-${randomUUID()}` }));
  const ranges: Range[] = downloads.flatMap(({ item, url, temp }) =>
    planRanges(item.clip.size, rangeBytes).map(([first, last], k) => ({ item, url, first, last, part: `${temp}.r${k}` })),
  );
  let missing = await fetchRanges(vm, ranges, connections);
  const retried = missing.length;
  if (missing.length) missing = await fetchRanges(vm, missing, connections);
  const fetchedMs = performance.now() - downloadStart;
  const failed = new Set(missing.map(({ item }) => item));
  log("download", fetchedMs, {
    clips: ready.length,
    ranges: ranges.length,
    retried,
    failed: failed.size,
    bytes: totalBytes,
    mbps: mbPerSecond(
      ready.filter(({ item }) => !failed.has(item)).reduce((s, { item }) => s + item.clip.size, 0),
      fetchedMs,
    ),
  });

  await Promise.all(
    downloads.map(async ({ item, temp }) => {
      const parts = ranges.filter(range => range.item === item).map(range => range.part);
      if (!failed.has(item)) {
        try {
          await vm.run("sh", ["-c", ASSEMBLE, "assemble", temp, item.path, String(item.clip.size), ...parts]);
          log("clip-staged", performance.now() - downloadStart, {
            clip: item.index + 1,
            bytes: item.clip.size,
            via: "direct",
            mbps: mbPerSecond(item.clip.size, performance.now() - downloadStart),
          });
          return;
        } catch {
          /* Fall through: clean up and relay this clip. */
        }
      }
      await vm.run("rm", ["-f", "--", temp, ...parts]).catch(() => undefined);
      relay.push(item);
    }),
  );
  return relay;
}
