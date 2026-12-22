// Migration runner core (plan step 11). One runner for PGlite, Docker Postgres and Supabase.
//
// - Migrations are plain SQL files `db/migrations/NNNN_name.sql`, applied in name order, each in its own
//   transaction together with its bookkeeping row. psql meta-commands (`\set`, `\i`, ...) are refused.
// - The bookkeeping table is created before the first migration, so 0001's revokes cover it (C9).
// - Applied migrations are immutable: a checksum (sha256 of the file, CRLF normalised to LF) is stored per
//   file, and the runner refuses to do anything if an applied file changed, disappeared, or if a pending file
//   sorts before an applied one.
// - The local role bootstrap (db/local/roles.sql) is applied only when asked (PGlite and Docker only), and
//   only on a fresh database, before the bookkeeping table exists, so the table is created under the same
//   default privileges Supabase would give it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const BOOKKEEPING_TABLE = "public.pemira_schema_migrations";
const ADVISORY_LOCK_KEY = 726_2019_011; // fixed: "pemira migrate"
const NAME_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

export class MigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = "MigrationError";
  }
}

/** @param {string | Buffer} content */
export function checksumOf(content) {
  const text = Buffer.isBuffer(content) ? content.toString("utf8") : content;
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}

/** Refuses psql meta-commands: the file must run unchanged through a plain client. */
export function assertPlainSql(name, sql) {
  const lines = sql.replace(/\r\n/g, "\n").split("\n");
  const bad = lines.findIndex((l) => /^\s*\\[A-Za-z!?]/.test(l));
  if (bad !== -1) {
    throw new MigrationError(`${name}:${bad + 1}: psql meta-command found (${lines[bad].trim().slice(0, 40)}); migrations must be plain SQL`);
  }
}

/** @param {string} dir @returns {{ name: string, sql: string, checksum: string }[]} */
export function listMigrations(dir) {
  if (!fs.existsSync(dir)) return [];
  const names = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  for (const n of names) {
    if (!NAME_RE.test(n)) throw new MigrationError(`unexpected file name ${n} in ${dir} (expected NNNN_lower_snake.sql)`);
  }
  const seen = new Set();
  return names.map((name) => {
    const num = name.slice(0, 4);
    if (seen.has(num)) throw new MigrationError(`two migrations share the number ${num}`);
    seen.add(num);
    const sql = fs.readFileSync(path.join(dir, name), "utf8");
    assertPlainSql(name, sql);
    return { name, sql, checksum: checksumOf(sql) };
  });
}

/**
 * @typedef {{
 *   engine: "pglite" | "postgres",
 *   exec: (sql: string) => Promise<void>,
 *   query: (sql: string, params?: unknown[]) => Promise<Record<string, any>[]>,
 * }} Db
 */

/** @param {Db} db */
export async function bookkeepingExists(db) {
  const rows = await db.query(`SELECT to_regclass('${BOOKKEEPING_TABLE}') IS NOT NULL AS present`);
  return rows[0].present === true;
}

/** @param {Db} db */
export async function appliedMigrations(db) {
  if (!(await bookkeepingExists(db))) return [];
  return db.query(`SELECT filename, checksum FROM ${BOOKKEEPING_TABLE} ORDER BY filename`);
}

/**
 * Compares applied rows with the files on disk. Throws on any changed, missing or out-of-order file.
 * @param {{ filename: string, checksum: string }[]} applied
 * @param {{ name: string, checksum: string }[]} files
 */
export function verifyApplied(applied, files) {
  const byName = new Map(files.map((f) => [f.name, f]));
  for (const row of applied) {
    const f = byName.get(row.filename);
    if (!f) throw new MigrationError(`applied migration ${row.filename} is missing from the migrations directory; applied migrations are immutable`);
    if (f.checksum !== row.checksum) {
      throw new MigrationError(
        `checksum mismatch for applied migration ${row.filename} (database ${row.checksum.slice(0, 12)}..., file ${f.checksum.slice(0, 12)}...). ` +
          "Applied migrations are immutable: revert the file and add a new migration instead.",
      );
    }
  }
  const appliedNames = new Set(applied.map((r) => r.filename));
  const lastApplied = applied.length ? applied[applied.length - 1].filename : null;
  const pending = files.filter((f) => !appliedNames.has(f.name));
  if (lastApplied) {
    const early = pending.find((f) => f.name < lastApplied);
    if (early) throw new MigrationError(`pending migration ${early.name} sorts before the already applied ${lastApplied}; renumber it`);
  }
  return pending;
}

/**
 * Applies pending migrations.
 * @param {Db} db
 * @param {{ migrationsDir: string, rolesFile?: string | null, applyLocalRoles?: boolean, log?: (m: string) => void }} opts
 * @returns {Promise<{ applied: string[], alreadyApplied: string[], rolesApplied: boolean }>}
 */
export async function migrate(db, { migrationsDir, rolesFile = null, applyLocalRoles = false, log = () => {} }) {
  const files = listMigrations(migrationsDir);
  await db.query(`SELECT pg_advisory_lock(${ADVISORY_LOCK_KEY})`);
  try {
    let rolesApplied = false;
    const fresh = !(await bookkeepingExists(db));
    if (fresh && applyLocalRoles && rolesFile && fs.existsSync(rolesFile)) {
      const sql = fs.readFileSync(rolesFile, "utf8");
      assertPlainSql(path.basename(rolesFile), sql);
      log(`applying local role bootstrap ${path.basename(rolesFile)}`);
      await inTransaction(db, sql, `role bootstrap ${path.basename(rolesFile)}`);
      rolesApplied = true;
    }
    if (fresh) {
      await db.exec(
        `CREATE TABLE IF NOT EXISTS ${BOOKKEEPING_TABLE} (
           filename   text PRIMARY KEY,
           checksum   text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
           applied_at timestamptz NOT NULL DEFAULT now()
         );
         ALTER TABLE ${BOOKKEEPING_TABLE} ENABLE ROW LEVEL SECURITY;`,
      );
    }
    const applied = await appliedMigrations(db);
    const pending = verifyApplied(applied, files);
    for (const f of pending) {
      log(`applying ${f.name}`);
      await inTransaction(
        db,
        `${f.sql}\n;\nINSERT INTO ${BOOKKEEPING_TABLE} (filename, checksum) VALUES ('${f.name}', '${f.checksum}');`,
        f.name,
      );
    }
    return { applied: pending.map((f) => f.name), alreadyApplied: applied.map((r) => r.filename), rolesApplied };
  } finally {
    await db.query(`SELECT pg_advisory_unlock(${ADVISORY_LOCK_KEY})`).catch(() => {});
  }
}

/** @param {Db} db @param {string} sql @param {string} what */
async function inTransaction(db, sql, what) {
  await db.exec("BEGIN");
  try {
    await db.exec(sql);
    await db.exec("COMMIT");
  } catch (e) {
    await db.exec("ROLLBACK").catch(() => {});
    const err = new MigrationError(`${what} failed: ${e instanceof Error ? e.message : String(e)}`);
    err.cause = e;
    throw err;
  }
}
