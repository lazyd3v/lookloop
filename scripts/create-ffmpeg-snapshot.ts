// Builds the Sandbox snapshot referenced by LOOKLOOP_FFMPEG_SNAPSHOT.
// Usage: vercel env pull .env.local && node --env-file=.env.local --import tsx scripts/create-ffmpeg-snapshot.ts
// Then: vercel env add LOOKLOOP_FFMPEG_SNAPSHOT production (value printed below) and redeploy.
import { Sandbox } from "@vercel/sandbox";

async function main() {
  const sandbox = await Sandbox.create({ persistent: false, resources: { vcpus: 2 }, timeout: 600_000, networkPolicy: "allow-all" });
  const run = async (cmd: string, args: string[], sudo = false) => {
    const result = await sandbox.runCommand({ cmd, args, sudo, ...(sudo && { env: { DEBIAN_FRONTEND: "noninteractive" } }) });
    if (result.exitCode !== 0) throw new Error(`${cmd} failed (${result.exitCode}): ${(await result.stderr()).slice(-500)}`);
    return result.stdout();
  };
  try {
    await run(
      "sed",
      [
        "-i",
        "-E",
        "s#http://((archive|security)\\.ubuntu\\.com/ubuntu/?)([[:space:]]|$)#https://\\1\\3#g",
        "/etc/apt/sources.list.d/ubuntu.sources",
      ],
      true,
    );
    await run("apt-get", ["update", "-qq"], true);
    await run("apt-get", ["install", "-qq", "-y", "--no-install-recommends", "ffmpeg", "fonts-dejavu-core"], true);
    console.log((await run("ffmpeg", ["-version"])).split("\n")[0]);
    await run("test", ["-r", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"]);
    // expiration: 0 keeps the snapshot until it is deleted, so production never
    // silently falls back to installing packages on every reel.
    const snapshot = await sandbox.snapshot({ expiration: 0 });
    console.log(`LOOKLOOP_FFMPEG_SNAPSHOT=${snapshot.snapshotId}`);
  } catch (error) {
    await sandbox.stop().catch(() => undefined);
    throw error;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
