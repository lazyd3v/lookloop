// Shared ffmpeg arguments and a runner that reports encoding progress.
import type { MediaVM } from "./vm/media-vm";

export const inputFlags = ["-protocol_whitelist", "file,pipe", "-f", "mov"];
export const ffFlags = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];

/**
 * Runs ffmpeg with machine-readable progress on stdout and reports the share
 * of `outputSec` written so far (0–1). `args` must not write to stdout.
 */
export async function ffmpegTracked(vm: MediaVM, args: string[], outputSec: number, onFraction?: (fraction: number) => void) {
  if (!onFraction || !(outputSec > 0)) return void (await vm.run("ffmpeg", args));
  let pending = "";
  await vm.run("ffmpeg", ["-progress", "pipe:1", "-nostats", ...args], text => {
    const lines = (pending + text).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      // `out_time_us`, and `out_time_ms` despite its name, are microseconds.
      const match = /^out_time_(?:us|ms)=(\d+)/.exec(line);
      if (match) onFraction(Math.min(1, Number(match[1]) / 1e6 / outputSec));
    }
  });
  onFraction(1);
}
export const parseNumber = (n: unknown) => {
  const number = Number(n);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};
