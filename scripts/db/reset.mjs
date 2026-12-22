#!/usr/bin/env node
// pnpm db:reset [--pglite <dir> | --url <url>] [--seed]
//
// Recreates a LOCAL database from empty: role bootstrap, every migration, and (with --seed) the target seed.
//   - default: the PGlite dev database. Deletes `.pglite/data` and rebuilds it in-process. Refused while the
//     dev server (pnpm dev / pnpm db:dev) runs: stop it first.
//   - DATABASE_URL / --url / PGHOST: a local Postgres (Docker). Drops and recreates that database
//     (DROP DATABASE ... WITH (FORCE)); refuses the maintenance database `postgres`.
// Any host that is not on the local allowlist is refused, whether it comes from the URL, PGHOST or a host=
// parameter. The remote reset is a different command with its own refusals (plan step 12).
import fs from "node:fs";
import { migrationsDir, openPg, parseArgs, pgliteLockFile, rolesFile } from "./lib/db.mjs";
import { acquireLock } from "./lib/lock.mjs";
import { migrate } from "./lib/migrate.mjs";
import { withDatabaseName } from "./lib/scratch-db.mjs";
import { describeTarget, guardLocal, openTarget, resolveTarget } from "./lib/target.mjs";
import { runSeed } from "./seed.mjs";

const say = (m) => console.log(`[db:reset] ${m}`);

/** @param {Record<string, string | boolean>} opts @param {Record<string, string | undefined>} [env] */
export async function reset(opts, env = process.env) {
  const target = resolveTarget(opts, env);
  guardLocal(target, "reset this database", env);
  if (target.kind === "pglite-server") {
    throw new Error(`the PGlite dev server is running (pid ${target.pid}); stop pnpm dev / pnpm db:dev first, then run db:reset again`);
  }
  if (target.kind === "pglite-memory") throw new Error("nothing to reset for an in-memory database");
  const t0 = Date.now();
  if (target.kind === "pglite-dir") {
    // Hold the lock while deleting so a server cannot start on a half-deleted directory.
    const lockFile = target.local ? pgliteLockFile(env) : `${target.dir}.lock`;
    const lock = acquireLock(lockFile, { kind: "db:reset", dataDir: target.dir }, say);
    try {
      fs.rmSync(target.dir, { recursive: true, force: true });
    } finally {
      lock.release();
    }
    say(`deleted ${target.dir}`);
  } else {
    if (!target.url) throw new Error("db:reset of a Docker database needs DATABASE_URL or --url (with the database name)");
    const dbName = decodeURIComponent(new URL(target.url).pathname.replace(/^\//, ""));
    if (!dbName || dbName === "postgres" || dbName.startsWith("template")) {
      throw new Error(`refusing to drop the database "${dbName || "(none)"}"; point the URL at an application database`);
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(dbName)) throw new Error(`unexpected database name ${dbName}`);
    const admin = await openPg(withDatabaseName(target.url, "postgres"));
    try {
      await admin.exec(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.exec(`CREATE DATABASE "${dbName}"`);
    } finally {
      await admin.close();
    }
    say(`recreated database ${dbName}`);
  }
  const db = await openTarget(target, "db:reset");
  try {
    const r = await migrate(db, { migrationsDir, rolesFile, applyLocalRoles: true, log: (m) => say(m) });
    say(`${describeTarget(target)}: ${r.applied.length} migration(s) applied${r.rolesApplied ? " after the role bootstrap" : ""} in ${Date.now() - t0} ms`);
    if (opts.seed) await runSeed(db, say);
  } finally {
    await db.close();
  }
}

if (process.argv[1]?.endsWith("reset.mjs")) {
  try {
    await reset(parseArgs(process.argv.slice(2)).opts);
  } catch (e) {
    console.error(`[db:reset] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
