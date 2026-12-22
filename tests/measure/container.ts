/**
 * Runs a measurement under Vercel Hobby's shape: one CPU and 2 GB (plan step 26). The host half fills a scratch
 * database of the disposable server, then runs the script again (`--inside`) in a container limited to `--cpus 1
 * --memory 2g` without swap, with this machine's node and this directory mounted read-only. The container is removed
 * when it ends.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Half of 300 s and half of 2 GB. */
export const LIMIT = { seconds: 150, bytes: 1024 ** 3 };
const IMAGE = "postgres:17"; // already present for the test database; only its C library is used

/** `script` is relative to the project; `seed` runs on top of the target seed. */
export async function runInContainer(script: string, seed: string): Promise<void> {
  const { migrationsDir, openPg, rolesFile } = await import("../../scripts/db/lib/db.mjs");
  const { migrate } = await import("../../scripts/db/lib/migrate.mjs");
  const { createScratchDatabase } = await import("../../scripts/db/lib/scratch-db.mjs");
  const { buildTargetSeedSql } = await import("../contract/seed/target");
  if (!process.env.PEMIRA_TEST_DATABASE_URL) throw new Error("run through scripts/db/docker-pg.mjs");
  const scratch = await createScratchDatabase(process.env.PEMIRA_TEST_DATABASE_URL, "pemira_measure");
  const c = await openPg(scratch.url);
  await migrate(c, { migrationsDir, rolesFile, applyLocalRoles: true });
  await c.exec(await buildTargetSeedSql(new Date()));
  await c.exec(seed);
  await c.close();
  const root = path.resolve(import.meta.dirname, "../..");
  const env = {
    DATABASE_URL: scratch.url, DB_POOL_MAX: "3", JWT_SECRET: "measure-only-jwt-secret-000000000000000000", ACCOUNT_CODE_PEPPER: "measure-only-account-code-pepper-0000000000",
    APP_ORIGINS: "http://localhost", SUPABASE_URL: "http://127.0.0.1:9", SUPABASE_SECRET_KEY: "measure-only", SUPABASE_MEDIA_BUCKET: "pemira-media",
    SUPABASE_BRANDING_BUCKET: "pemira-branding", SUPABASE_SIGNATURE_BUCKET: "pemira-signatures", SUPABASE_IMPORT_BUCKET: "pemira-imports", TMPDIR: "/tmp",
  };
  const r = spawnSync(
    "docker",
    ["run", "--rm", "--network", "host", "--cpus", "1", "--memory", "2g", "--memory-swap", "2g", "--read-only", "--tmpfs", "/tmp", "--user", "1000:1000",
      ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "-v", `${fs.realpathSync(process.execPath)}:/usr/local/bin/node:ro`, "-v", `${root}:/app:ro`, "-w", "/app",
      "--entrypoint", "/usr/local/bin/node", IMAGE, "--conditions=react-server", "--import", "tsx", script, "--inside"],
    { stdio: "inherit" },
  );
  await scratch.drop();
  process.exitCode = r.status ?? 1;
}

/** Times a request to its last byte and reports it with CPU time and peak memory. */
export async function measureResponse(request: () => Promise<Response>) {
  const cgroup = (f: string) => { try { return fs.readFileSync(`/sys/fs/cgroup/${f}`, "utf8").trim(); } catch { return "n/a"; } };
  const mb = (n: number) => `${(n / 1024 ** 2).toFixed(1)} MB`;
  const base = process.memoryUsage().rss;
  const cpu = process.cpuUsage();
  const start = performance.now();
  const res = await request();
  if (!res.ok) throw new Error(`status ${res.status}: ${await res.text()}`);
  const firstByteMs = performance.now() - start;
  let bytes = 0;
  let chunks = 0;
  for (const reader = res.body!.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    chunks++;
  }
  const seconds = (performance.now() - start) / 1000;
  const used = process.cpuUsage(cpu);
  const peak = Math.max(process.resourceUsage().maxRSS * 1024, Number(cgroup("memory.peak")) || 0);
  return {
    seconds, bytes, peak,
    report: {
      limits: `cpu.max ${cgroup("cpu.max")}, memory.max ${cgroup("memory.max")}`, seconds: seconds.toFixed(2), firstByteMs: Math.round(firstByteMs),
      cpuSeconds: ((used.user + used.system) / 1e6).toFixed(2), response: mb(bytes), chunks, rssBefore: mb(base), peakMemory: mb(peak),
    },
  };
}

export function finish(report: object, ok: boolean): never {
  console.log(JSON.stringify(report, null, 2));
  console.log(ok ? "within half of 300 s and half of 2 GB" : "OVER THE LIMIT");
  process.exit(ok ? 0 : 1);
}
