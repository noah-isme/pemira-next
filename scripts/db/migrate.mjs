#!/usr/bin/env node
// pnpm db:migrate [--pglite-memory | --pglite <dir> | --url <url>] [--dir <migrations dir>] [--no-local-roles] [--status]
//
// Applies pending migrations from db/migrations (see scripts/db/lib/migrate.mjs for the rules).
// Local targets (PGlite, or a host on the local allowlist) get the role bootstrap db/local/roles.sql on a
// fresh database. A non-local host is refused here: applying migrations to Supabase is the separate,
// confirmed runbook step of plan step 12, which will call the same runner core without the role bootstrap.
import { parseArgs, migrationsDir, rolesFile } from "./lib/db.mjs";
import { appliedMigrations, listMigrations, migrate, verifyApplied } from "./lib/migrate.mjs";
import { describeTarget, guardLocal, openTarget, resolveTarget } from "./lib/target.mjs";

const { opts } = parseArgs(process.argv.slice(2));
const target = resolveTarget(opts);
const dir = typeof opts.dir === "string" ? opts.dir : migrationsDir;

try {
  guardLocal(target, "run migrations from the local runner");
  const db = await openTarget(target, "migrate");
  try {
    if (opts.status) {
      const files = listMigrations(dir);
      const applied = await appliedMigrations(db);
      const pending = verifyApplied(applied, files);
      console.log(JSON.stringify({ target: describeTarget(target), applied: applied.map((r) => r.filename), pending: pending.map((f) => f.name) }, null, 2));
    } else {
      const r = await migrate(db, {
        migrationsDir: dir,
        rolesFile,
        applyLocalRoles: !opts["no-local-roles"],
        log: (m) => console.log(`[migrate] ${m}`),
      });
      console.log(`[migrate] ${describeTarget(target)}: ${r.applied.length} applied, ${r.alreadyApplied.length} already applied${r.rolesApplied ? ", role bootstrap applied" : ""}`);
    }
  } finally {
    await db.close();
  }
} catch (e) {
  console.error(`[migrate] ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
