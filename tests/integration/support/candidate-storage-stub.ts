/**
 * The storage stand-in of the e2e stacks, with the real bucket limits and a chosen media bucket name, for one
 * test file. It sets the environment the server modules read, so call it before their first use.
 */
import { spawn } from "node:child_process";
import net from "node:net";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";

const KEY = "sb_secret_integration-stub";

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

export async function startCandidateStorageStub(mediaBucket = "pemira-media"): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const child = spawn(process.execPath, ["tests/e2e/support/supabase-stub.mjs", String(port), "--buckets", "db/storage/buckets.json", "--secret", KEY], {
    cwd: projectRoot,
    env: { PATH: process.env.PATH, SUPABASE_MEDIA_BUCKET: mediaBucket } as unknown as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => child.stdout!.on("data", (c) => String(c).includes("listening") && resolve()));
  const url = `http://127.0.0.1:${port}`;
  process.env.SUPABASE_URL = url;
  process.env.SUPABASE_SECRET_KEY = KEY;
  process.env.SUPABASE_MEDIA_BUCKET = mediaBucket;
  return { url, stop: () => void child.kill() };
}
