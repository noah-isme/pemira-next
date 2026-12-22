/**
 * The e2e stack (plan step 11; the only one since step 16). Every /api/v1 request is served by Route Handlers.
 *
 *   postgres:17 (docker, ephemeral, tmpfs)  <- db/local/roles.sql + db/migrations/* through the migration runner,
 *                                              then the target seed (tests/contract/seed/target.ts)
 *   Supabase Storage stand-in               <- supabase-stub.mjs in configured mode (db/storage/buckets.json limits)
 *   Next.js                                 <- production build of a snapshot of this tree
 *
 * CLI:  tsx tests/e2e/support/stack-next.ts up|down|status
 * playwright.next.config.ts calls up()/down() unless E2E_BASE_URL is set.
 * It only stops what it started: the container named below and the pids in its own state file.
 */
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = __dirname;
export const projectRoot = path.resolve(here, "../../..");

export const ports = {
  pg: Number(process.env.E2E_NEXTMODE_PG_PORT ?? 55437),
  next: Number(process.env.E2E_NEXTMODE_NEXT_PORT ?? 3107),
  storage: Number(process.env.E2E_NEXTMODE_STORAGE_PORT ?? 18088),
};
export const containerName = process.env.E2E_NEXTMODE_CONTAINER ?? "pemira-next-pg-target-e2e";
/** The rehearsal (scripts/rehearsal/local-stack.ts) runs the same stack beside this one: without the seed, with its own limits. */
const withSeed = process.env.E2E_NEXTMODE_EMPTY !== "1";
export const TARGET_IMAGE = process.env.PEMIRA_TARGET_PG_IMAGE ?? "postgres:17";
export const work = process.env.E2E_NEXTMODE_WORK ?? path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "pemira-next-e2e-nextmode");
const stateFile = path.join(work, "state.json");
const logDir = path.join(work, "logs");
const requestLogFile = path.join(logDir, "requests.log");

export const urls = {
  next: `http://127.0.0.1:${ports.next}`,
  storage: `http://127.0.0.1:${ports.storage}`,
  database: `postgres://postgres:localdev@127.0.0.1:${ports.pg}/pemira?sslmode=disable`,
};

// Local-only fixtures; nothing here is a secret.
export const STORAGE_KEY = "e2e-nextmode-storage-key";
export const JWT_SECRET = "e2e-nextmode-local-jwt-secret-0123456789abcdef";

type State = { pids: Record<string, number> };
const log = (m: string) => console.log(`[e2e-next-stack] ${m}`);

function run(cmd: string, args: string[], opts: SpawnSyncOptions = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
  return { code: r.status ?? 1, out: String(r.stdout ?? ""), err: String(r.stderr ?? "") };
}
function must(cmd: string, args: string[], opts: SpawnSyncOptions = {}) {
  const r = run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.code})\n${r.out}\n${r.err}`);
  return r.out;
}
const readState = (): State => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8")) as State;
  } catch {
    return { pids: {} };
  }
};
const writeState = (s: State) => {
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(s, null, 2));
};

async function waitFor(what: string, probe: () => Promise<boolean> | boolean, timeoutMs: number, intervalMs = 500) {
  const end = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < end) {
    try {
      if (await probe()) return;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`timed out waiting for ${what}${last ? `: ${String(last)}` : ""}`);
}
const httpOk = async (url: string) => (await fetch(url, { signal: AbortSignal.timeout(3000) })).status < 500;

type Env = Record<string, string | undefined>;
function spawnDetached(name: string, cmd: string, args: string[], opts: { cwd: string; env: Env }) {
  fs.mkdirSync(logDir, { recursive: true });
  const out = fs.openSync(path.join(logDir, `${name}.log`), "a");
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", out, out] });
  child.unref();
  if (!child.pid) throw new Error(`failed to start ${name}`);
  const s = readState();
  s.pids[name] = child.pid;
  writeState(s);
}
function killGroup(pid: number) {
  for (const sig of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        return;
      }
    }
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

// ---------------------------------------------------------------- postgres (target schema)

async function startDatabase() {
  run("docker", ["rm", "-f", containerName]);
  must("docker", [
    "run", "-d", "--name", containerName,
    "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_PASSWORD=localdev", "-e", "POSTGRES_DB=pemira",
    "-p", `127.0.0.1:${ports.pg}:5432`, "--tmpfs", "/var/lib/postgresql/data:rw", TARGET_IMAGE,
  ]);
  const { openPg, migrationsDir, rolesFile } = await import("../../../scripts/db/lib/db.mjs");
  const { migrate } = await import("../../../scripts/db/lib/migrate.mjs");
  const { runSeed, SeedMissingError } = await import("../../../scripts/db/seed.mjs");
  // The entrypoint restarts the server after initdb: require two successful probes in a row.
  let ok = 0;
  await waitFor(
    `${TARGET_IMAGE} ready`,
    async () => {
      try {
        const c = await openPg(urls.database);
        await c.close();
        ok++;
      } catch {
        ok = 0;
      }
      return ok >= 2;
    },
    90_000,
    700,
  );
  const db = await openPg(urls.database);
  try {
    const r = await migrate(db, { migrationsDir, rolesFile, applyLocalRoles: true, log: (m: string) => log(m) });
    log(`${TARGET_IMAGE} container ${containerName} on :${ports.pg}, ${r.applied.length} migration(s) applied`);
    try {
      if (withSeed) await runSeed(db, (m: string) => log(m));
    } catch (e) {
      if (!(e instanceof SeedMissingError)) throw e;
      log("target seed not present yet (plan step 13): the database has the schema only");
    }
  } finally {
    await db.close();
  }
}

/** Direct SQL against the e2e database (psql in the container), used by specs to assert or arrange state. */
export function sql(statement: string): string[][] {
  return must("docker", ["exec", containerName, "psql", "-U", "postgres", "-d", "pemira", "-v", "ON_ERROR_STOP=1", "-qAt", "-c", statement])
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("|"));
}

// ---------------------------------------------------------------- storage stand-in (configured mode)

async function startStorage() {
  spawnDetached("storage-stub", process.execPath, [
    path.join(here, "supabase-stub.mjs"), String(ports.storage),
    "--buckets", path.join(projectRoot, "db/storage/buckets.json"), "--secret", STORAGE_KEY,
  ], { cwd: work, env: { PATH: process.env.PATH } });
  await waitFor("storage stand-in", () => httpOk(`${urls.storage}/__uploads`), 10_000, 200);
  log(`storage stand-in on :${ports.storage}`);
}

// ---------------------------------------------------------------- next

function nextEnv(): Env {
  const buckets = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets as Record<string, { env: string; default: string }>;
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    DATABASE_URL: urls.database,
    DB_POOL_MAX: "3",
    JWT_SECRET,
    ACCOUNT_CODE_PEPPER: "e2e-nextmode-account-code-pepper-0123456789",
    APP_ORIGINS: urls.next,
    SUPABASE_URL: urls.storage,
    SUPABASE_SECRET_KEY: STORAGE_KEY,
    ...Object.fromEntries(Object.values(buckets).map((b) => [b.env, b.default])),
    NEXT_PUBLIC_ELECTION_ID: "1",
    // The suite signs in from one address far more often than a person would (defaults: 5 per account and 20 per
    // address; the limits themselves are tested in tests/integration/server/throttle.test.ts).
    AUTH_PAIR_LIMIT: "900",
    AUTH_IDENTIFIER_LIMIT: "1000",
    AUTH_IP_LIMIT_PER_MINUTE: "900",
    AUTH_HASH_CAP_PER_MINUTE: "1000",
    ...(JSON.parse(process.env.E2E_NEXTMODE_ENV ?? "{}") as Env),
  };
}

async function startNext() {
  const app = process.env.E2E_NEXTMODE_APP_DIR ?? path.join(work, "app");
  if (!process.env.E2E_NEXTMODE_APP_DIR) {
    log(`snapshotting ${projectRoot} -> ${app}`);
    fs.mkdirSync(app, { recursive: true });
    must("rsync", [
      "-a", "--delete",
      "--exclude", "node_modules", "--exclude", ".next", "--exclude", ".git", "--exclude", "tests", "--exclude", ".pglite",
      "--exclude", "docs", "--exclude", "db", "--exclude", ".env*", "--exclude", "*.tsbuildinfo",
      "--filter", "hide /scripts", // not part of the app; its tests import scripts/db, which is not copied. "hide" also deletes an old copy
      `${projectRoot}/`, `${app}/`,
    ]);
    const nm = ["-a", "--delete", "--exclude", ".cache"];
    const linked = run("rsync", [...nm, `--link-dest=${projectRoot}/node_modules/`, `${projectRoot}/node_modules/`, `${app}/node_modules/`]);
    if (linked.code !== 0) must("rsync", [...nm, `${projectRoot}/node_modules/`, `${app}/node_modules/`]);
  }
  const nextBin = path.join(app, "node_modules/.bin/next");
  if (process.env.E2E_SKIP_BUILD !== "1") {
    log("next build");
    fs.rmSync(path.join(app, ".next"), { recursive: true, force: true });
    const r = run(nextBin, ["build"], { cwd: app, env: nextEnv() as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 * 1024 });
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "next-build.log"), r.out + r.err);
    if (r.code !== 0) throw new Error(`next build failed, see ${path.join(logDir, "next-build.log")}\n${(r.out + r.err).slice(-3000)}`);
  }
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(requestLogFile, "");
  spawnDetached("next", nextBin, ["start", "-p", String(ports.next), "-H", "127.0.0.1"], {
    cwd: app,
    env: { ...nextEnv(), NODE_OPTIONS: `--import ${pathToFileURL(path.join(here, "request-log.mjs"))}`, E2E_REQUEST_LOG: requestLogFile },
  });
  await waitFor("Next.js", () => httpOk(urls.next), 60_000);
  log(`Next.js on :${ports.next}`);
}

export type LoggedRequest = { method: string; url: string; referer: string | null; length: number; chunked: boolean };
/** Every request the server has received since it started (support/request-log.mjs). */
export function requestLog(): LoggedRequest[] {
  return fs
    .readFileSync(requestLogFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LoggedRequest);
}

// ---------------------------------------------------------------- public API

export async function up() {
  fs.mkdirSync(work, { recursive: true });
  await down();
  writeState({ pids: {} });
  try {
    await startDatabase();
    await startStorage();
    await startNext();
  } catch (e) {
    await down();
    throw e;
  }
}

export async function down() {
  const s = readState();
  for (const [name, pid] of Object.entries(s.pids)) {
    log(`stopping ${name} (pid ${pid})`);
    killGroup(pid);
  }
  writeState({ pids: {} });
  run("docker", ["rm", "-f", containerName]);
}

export function status() {
  const c = run("docker", ["ps", "--filter", `name=^${containerName}$`, "--format", "{{.Names}} {{.Status}}"]);
  console.log(JSON.stringify({ work, urls, pids: readState().pids, postgres: c.out.trim() || "not running" }, null, 2));
}

if (require.main === module) {
  const cmd = process.argv[2];
  (async () => {
    if (cmd === "up") await up();
    else if (cmd === "down") await down();
    else if (cmd === "status") status();
    else {
      console.error("usage: tsx tests/e2e/support/stack-next.ts up|down|status");
      process.exit(2);
    }
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
