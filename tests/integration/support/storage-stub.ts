/** The Supabase Storage stand-in (tests/e2e/support/supabase-stub.mjs) on a free port, for one test file. */
import { spawn } from "node:child_process";
import net from "node:net";
import { projectRoot } from "../../../scripts/db/lib/db.mjs";

/** Call before the first request that reaches storage: it points SUPABASE_URL at the stand-in. */
export async function startStorageStub(): Promise<{ url: string; stop: () => void }> {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  const key = process.env.SUPABASE_SECRET_KEY!;
  const proc = spawn(process.execPath, ["tests/e2e/support/supabase-stub.mjs", String(port), "--buckets", "db/storage/buckets.json", "--secret", key], {
    cwd: projectRoot,
    env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => proc.stdout!.on("data", (c) => String(c).includes("listening") && resolve()));
  const url = `http://127.0.0.1:${port}`;
  process.env.SUPABASE_URL = url;
  return { url, stop: () => void proc.kill() };
}
