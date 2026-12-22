// Shared paths and database adapters for the scripts under scripts/db/.
// An adapter is { engine, exec(sql), query(sql, params) -> rows, close() } over either an in-process PGlite
// (a data directory or memory) or a node-postgres client (Docker Postgres, the PGlite dev server, Supabase).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
export const migrationsDir = path.join(projectRoot, "db/migrations");
export const rolesFile = path.join(projectRoot, "db/local/roles.sql");

/** Local PGlite state: `.pglite/` (gitignored). PGLITE_DIR relocates it. */
export function pgliteHome(env = process.env) {
  return path.resolve(env.PGLITE_DIR ?? path.join(projectRoot, ".pglite"));
}
export const pgliteDataDir = (env = process.env) => path.join(pgliteHome(env), "data");
export const pgliteLockFile = (env = process.env) => path.join(pgliteHome(env), "server.lock");
export const DEFAULT_PGLITE_PORT = 54331;
export const pglitePort = (env = process.env) => Number(env.PGLITE_PORT ?? DEFAULT_PGLITE_PORT);
/** The URL the app uses for the PGlite dev server. PGlite accepts any user/password; there is one database. */
export const pgliteUrl = (port) => `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`;

/** @param {string | undefined} dataDir undefined = in memory */
export async function openPglite(dataDir) {
  const { PGlite } = await import("@electric-sql/pglite");
  if (dataDir) fs.mkdirSync(dataDir, { recursive: true });
  const db = await PGlite.create(dataDir ? { dataDir } : {});
  return pgliteAdapter(db, true);
}

/** @param {import("@electric-sql/pglite").PGlite} db @param {boolean} owned close() closes the instance */
export function pgliteAdapter(db, owned) {
  return {
    engine: /** @type {const} */ ("pglite"),
    raw: db,
    exec: async (sql) => {
      await db.exec(sql);
    },
    query: async (sql, params) => (await db.query(sql, params)).rows,
    close: async () => {
      if (owned) await db.close();
    },
  };
}

/** @param {string | undefined} connectionString undefined = node-postgres reads PG* variables */
export async function openPg(connectionString) {
  const { default: pg } = await import("pg");
  const client = new pg.Client(connectionString ? { connectionString } : {});
  await client.connect();
  return {
    engine: /** @type {const} */ ("postgres"),
    raw: client,
    exec: async (sql) => {
      await client.query(sql);
    },
    query: async (sql, params) => (await client.query(sql, params)).rows,
    close: async () => {
      await client.end();
    },
  };
}

/** @typedef {Awaited<ReturnType<typeof openPg>> | Awaited<ReturnType<typeof openPglite>>} Adapter */

/** Minimal argv parser: --key value, --key=value, --flag. */
export function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) out[a.slice(2, eq)] = a.slice(eq + 1);
      else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
      else out[a.slice(2)] = true;
    } else rest.push(a);
  }
  return { opts: out, rest };
}

/** Database server version as an integer (e.g. 170004, 190000). @param {Adapter} db */
export async function serverVersionNum(db) {
  const rows = await db.query("SELECT current_setting('server_version_num')::int AS v");
  return Number(rows[0].v);
}
