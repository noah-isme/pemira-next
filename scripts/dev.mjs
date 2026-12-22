#!/usr/bin/env node
// pnpm dev [next dev options]: the PGlite dev database, a local storage stand-in and `next dev`,
// started together and stopped together.
//
// - The database is always the local PGlite one (`pnpm db:dev`, `.pglite/`): DATABASE_URL is set to it and
//   DB_POOL_MAX to 1 for the Next.js process, whatever .env.local says (a remote DATABASE_URL there, e.g. the
//   Supabase pooler copied in step 12, is ignored here with a notice; process env wins over .env files in Next).
// - Storage is always the local stand-in in the same way (scripts/dev-storage.mjs), unless the shell sets
//   PEMIRA_DEV_REMOTE_STORAGE=1.
// - Variables that are missing from the environment and .env files get local development values, so a fresh
//   checkout starts without .env.local. Values present in .env.local are left alone.
// - If the database fails to start (for example because it already runs) nothing else is started.
// `pnpm dev:next` runs plain `next dev` with whatever environment you give it: with the real project's values in
// .env.local it reads and writes the real project.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { devStorage, loadKeepingShell } from "./dev-storage.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const say = (m) => console.log(`[dev] ${m}`);
const STORAGE_PORT = Number(process.env.PEMIRA_DEV_STORAGE_PORT ?? 18089);
const DEV_SECRET_KEY = "local-dev-only-storage-key";

// What .env files would provide (Next's own loader), without letting them override this process's env.
const requireFromNext = createRequire(createRequire(import.meta.url).resolve("next/package.json"));
const { loadEnvConfig } = requireFromNext("@next/env");
// The loader also writes the files' values into process.env, so what the shell itself set is copied first.
const { shell, loaded } = loadKeepingShell(() => loadEnvConfig(root, true, { info: () => {}, error: console.error }, true));
const fileEnv = loaded.combinedEnv;
const has = (k) => !!(process.env[k] ?? fileEnv[k]);

/** @type {Record<string, string>} */
const overrides = {};
const children = [];
let exiting = false;

/** Stops Next.js first (so its pool does not see the database vanish), then the stand-in, then the database. */
function stopAll(code) {
  if (exiting) return;
  exiting = true;
  const hard = setTimeout(() => {
    for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
    process.exit(code);
  }, 15000);
  hard.unref();
  (async () => {
    for (const c of [...children].reverse()) {
      if (c.exitCode !== null || c.signalCode !== null) continue;
      const gone = new Promise((r) => c.once("exit", r));
      c.kill("SIGTERM");
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))]);
    }
    process.exit(code);
  })();
}
process.on("SIGINT", () => stopAll(0));
process.on("SIGTERM", () => stopAll(0));

// ---- 1. database
const db = spawn(process.execPath, [path.join(root, "scripts/db/pglite-server.mjs")], {
  cwd: root,
  stdio: ["ignore", "inherit", "inherit", "ipc"],
  env: process.env,
});
children.push(db);
const ready = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(null), 120_000);
  db.on("message", (m) => {
    if (m && typeof m === "object" && /** @type {any} */ (m).type === "ready") {
      clearTimeout(timer);
      resolve(/** @type {any} */ (m));
    }
  });
  db.on("exit", () => {
    clearTimeout(timer);
    resolve(null);
  });
});
if (!ready) {
  say("the database did not start (see the [pglite] lines above); nothing else was started");
  stopAll(db.exitCode && db.exitCode !== 0 ? db.exitCode : 1);
} else {
  db.on("exit", (code) => {
    if (!exiting) {
      say(`the database stopped (exit ${code}); stopping the rest`);
      stopAll(code || 1);
    }
  });

  const configuredDb = process.env.DATABASE_URL ?? fileEnv.DATABASE_URL;
  if (configuredDb && configuredDb !== ready.url) say("DATABASE_URL from the environment/.env files is ignored: pnpm dev always uses the local PGlite database");
  overrides.DATABASE_URL = ready.url;
  overrides.DB_POOL_MAX = "1";

  // ---- 2. storage stand-in
  const buckets = JSON.parse(fs.readFileSync(path.join(root, "db/storage/buckets.json"), "utf8")).buckets;
  const storage = devStorage({ shell, configured: has, buckets, port: STORAGE_PORT, key: DEV_SECRET_KEY });
  if (storage.notice) say(storage.notice);
  Object.assign(overrides, storage.overrides);
  if (storage.standIn) {
    const stub = spawn(
      process.execPath,
      [path.join(root, "tests/e2e/support/supabase-stub.mjs"), String(STORAGE_PORT), "--buckets", path.join(root, "db/storage/buckets.json"), "--secret", DEV_SECRET_KEY],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, ...storage.overrides } },
    );
    children.push(stub);
    say(`storage stand-in on ${overrides.SUPABASE_URL} (objects are kept in memory)`);
  }

  // ---- 3. local values for anything else that is missing
  const defaults = {
    JWT_SECRET: "local-dev-only-jwt-secret-not-a-secret-000000",
    ACCOUNT_CODE_PEPPER: "local-dev-only-account-code-pepper-0000000",
    APP_ORIGINS: `http://localhost:${process.env.PORT ?? 3000},http://127.0.0.1:${process.env.PORT ?? 3000}`,
    SUPABASE_SECRET_KEY: DEV_SECRET_KEY,
    NEXT_PUBLIC_ELECTION_ID: "1",
    ...Object.fromEntries(Object.values(buckets).map((b) => [b.env, b.default])),
  };
  const filled = [];
  for (const [k, v] of Object.entries(defaults)) {
    if (!has(k) && !(k in overrides)) {
      overrides[k] = v;
      filled.push(k);
    }
  }
  if (filled.length) say(`local development values for: ${filled.join(", ")}`);

  // Node sizes the libuv thread pool from the process environment when it starts; a value only in .env files
  // would come too late, so it is passed to the child (plan step 14, docs/auth-hashing.md).
  overrides.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE ?? fileEnv.UV_THREADPOOL_SIZE ?? "6";

  // ---- 4. next dev
  const nextBin = requireFromNext.resolve("next/dist/bin/next");
  const next = spawn(process.execPath, [nextBin, "dev", ...process.argv.slice(2)], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...overrides },
  });
  children.push(next);
  next.on("exit", (code) => {
    if (!exiting) stopAll(code ?? 0);
  });
}
