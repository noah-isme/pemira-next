// Which database a db:* command acts on.
//   --pglite-memory          an in-memory PGlite (tests)
//   --pglite <dir>           a PGlite data directory, opened in-process
//   --url <url>              any postgres URL (must pass the local-host guard unless the command allows remote)
//   (none)                   DATABASE_URL if set, else PGHOST if set (node-postgres reads PG* variables),
//                            else the local PGlite dev database: through its server if `pnpm db:dev` runs,
//                            otherwise its data directory `.pglite/data` opened in-process under the lock.
// .env files are NOT read: the db:* commands act only on what the shell gives them.
import path from "node:path";
import { assertLocalDatabase } from "./local-hosts.mjs";
import { acquireLock, pidAlive, readLock } from "./lock.mjs";
import { openPg, openPglite, pgliteDataDir, pgliteLockFile, pgliteUrl } from "./db.mjs";

/**
 * @typedef {{ kind: "pglite-memory" } | { kind: "pglite-dir", dir: string, local: boolean }
 *   | { kind: "pglite-server", url: string, pid: number } | { kind: "url", url: string | undefined, describe: string }} Target
 */

/** @param {Record<string, string | boolean>} opts @param {Record<string, string | undefined>} env @returns {Target} */
export function resolveTarget(opts, env = process.env) {
  if (opts["pglite-memory"]) return { kind: "pglite-memory" };
  if (typeof opts.pglite === "string") return { kind: "pglite-dir", dir: opts.pglite, local: false };
  if (typeof opts.url === "string") return { kind: "url", url: opts.url, describe: "--url" };
  if (env.DATABASE_URL) return { kind: "url", url: env.DATABASE_URL, describe: "DATABASE_URL" };
  if (env.PGHOST || env.PGHOSTADDR) return { kind: "url", url: undefined, describe: "PGHOST" };
  const lock = readLock(pgliteLockFile(env));
  if (lock && lock.kind === "server" && lock.port && pidAlive(lock.pid)) {
    return { kind: "pglite-server", url: pgliteUrl(lock.port), pid: lock.pid };
  }
  return { kind: "pglite-dir", dir: pgliteDataDir(env), local: true };
}

/** @param {Target} t */
export function describeTarget(t) {
  switch (t.kind) {
    case "pglite-memory":
      return "PGlite (in memory)";
    case "pglite-dir":
      return `PGlite data directory ${t.dir}`;
    case "pglite-server":
      return `PGlite dev server (pid ${t.pid})`;
    case "url":
      return `Postgres from ${t.describe}`;
  }
}

/**
 * Applies the local-host guard to a target (PGlite targets are local by construction).
 * @param {Target} t @param {string} purpose @param {Record<string, string | undefined>} env
 */
export function guardLocal(t, purpose, env = process.env) {
  if (t.kind === "url") assertLocalDatabase({ url: t.url, env, purpose });
  else assertLocalDatabase({ url: null, env, purpose }); // still refuse a remote PGHOST in the environment
}

/**
 * Opens a target. For the local PGlite data directory the single-process lock is held until close().
 * @param {Target} t @param {string} kind lock owner label
 */
export async function openTarget(t, kind = "script") {
  if (t.kind === "pglite-memory") return openPglite(undefined);
  if (t.kind === "pglite-server") return openPg(t.url);
  if (t.kind === "url") return openPg(t.url);
  const lockFile = t.local ? pgliteLockFile() : `${path.resolve(t.dir)}.lock`;
  const lock = acquireLock(lockFile, { kind, dataDir: t.dir }, (m) => console.error(`[db] ${m}`));
  try {
    const db = await openPglite(t.dir);
    const close = db.close;
    db.close = async () => {
      try {
        await close();
      } finally {
        lock.release();
      }
    };
    return db;
  } catch (e) {
    lock.release();
    throw e;
  }
}
