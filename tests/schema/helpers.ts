// Schema test helper (plan step 10). Applies the local role bootstrap and the migrations through the real
// runner (scripts/db/lib/migrate.mjs, which applies db/local/roles.sql on a fresh database, then creates its
// bookkeeping table, then the migrations) to (a) in-memory PGlite and (b) a disposable Docker postgres:17
// container.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

import { BOOKKEEPING_TABLE, checksumOf, migrate } from "../../scripts/db/lib/migrate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(here, "..", "..");
export const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
export const ROLES_SQL = join(ROOT, "db", "local", "roles.sql");

/** The runner's bookkeeping table, without the schema prefix. */
export const RUNNER_TABLE = BOOKKEEPING_TABLE.replace(/^public\./, "");
export { checksumOf };

export const DOCKER_IMAGE = "postgres:17";
export const dockerEnabled = process.env.PEMIRA_TEST_DOCKER === "1";
export const DOCKER_SKIP_MESSAGE =
  "Docker schema tests skipped: set PEMIRA_TEST_DOCKER=1 to run them against a disposable postgres:17 container.";

export type Row = Record<string, unknown>;

/** The minimal surface both engines share. One session per Db. */
export interface Db {
  readonly engine: "pglite" | "docker";
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

export interface DbError {
  code?: string;
  constraint?: string;
  message: string;
}

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f))
    .sort();
}

function runnerAdapter(db: Db) {
  return {
    engine: db.engine === "pglite" ? ("pglite" as const) : ("postgres" as const),
    exec: (sql: string) => db.exec(sql),
    query: (sql: string, params?: unknown[]) => db.query(sql, params),
  };
}

/**
 * Runs the real runner with the local role bootstrap. With migrations: false it is run against an empty
 * migrations directory, which leaves the database bootstrapped (roles, bookkeeping table) and nothing else;
 * a later call with migrations applies them.
 */
export async function bootstrapAndMigrate(db: Db, opts: { migrations?: boolean } = {}): Promise<void> {
  let dir = MIGRATIONS_DIR;
  let scratch: string | null = null;
  if (opts.migrations === false) {
    scratch = mkdtempSync(join(tmpdir(), "pemira-no-migrations-"));
    dir = scratch;
  }
  try {
    await migrate(runnerAdapter(db), { migrationsDir: dir, rolesFile: ROLES_SQL, applyLocalRoles: true });
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// PGlite
// ---------------------------------------------------------------------------------------------

export async function openPglite(): Promise<Db> {
  const pgl = await PGlite.create();
  return {
    engine: "pglite",
    async query<T extends Row = Row>(sql: string, params: unknown[] = []) {
      const res = await pgl.query<T>(sql, params);
      return res.rows;
    },
    async exec(sql: string) {
      await pgl.exec(sql);
    },
    async close() {
      await pgl.close();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Docker postgres:17
// ---------------------------------------------------------------------------------------------

export interface DockerPg {
  name: string;
  port: number;
  connect(database?: string): Promise<Db>;
  stop(): void;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") return reject(new Error("no port"));
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts a fresh, uniquely named container; only that container is ever stopped. */
export async function startDockerPostgres(): Promise<DockerPg> {
  const name = `pemira-schema-test-${randomBytes(4).toString("hex")}`;
  const port = await freePort();
  execFileSync(
    "docker",
    [
      "run", "-d", "--rm",
      "--name", name,
      "-e", "POSTGRES_PASSWORD=postgres",
      "-e", "POSTGRES_USER=postgres",
      "-e", "POSTGRES_DB=postgres",
      "-p", `127.0.0.1:${port}:5432`,
      DOCKER_IMAGE,
    ],
    { stdio: "pipe" },
  );
  const stop = () => {
    try {
      execFileSync("docker", ["rm", "-f", name], { stdio: "pipe" });
    } catch {
      // already gone
    }
  };
  const connect = async (database = "postgres"): Promise<Db> => {
    const client = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      password: "postgres",
      database,
    });
    await client.connect();
    return {
      engine: "docker",
      async query<T extends Row = Row>(sql: string, params: unknown[] = []) {
        const res = await client.query(sql, params);
        return res.rows as T[];
      },
      async exec(sql: string) {
        await client.query(sql);
      },
      async close() {
        await client.end();
      },
    };
  };
  // The image restarts the server once after initdb; wait until a query succeeds twice in a row.
  const deadline = Date.now() + 60_000;
  let ok = 0;
  while (ok < 2) {
    if (Date.now() > deadline) {
      stop();
      throw new Error(`postgres container ${name} did not become ready`);
    }
    try {
      execFileSync("docker", ["exec", name, "pg_isready", "-U", "postgres", "-h", "127.0.0.1"], { stdio: "pipe" });
      const db = await connect();
      await db.query("SELECT 1");
      await db.close();
      ok += 1;
    } catch {
      ok = 0;
    }
    await sleep(500);
  }
  return { name, port, connect, stop };
}

// ---------------------------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------------------------

/** Runs fn inside a transaction that is always rolled back. */
export async function inRollback(db: Db, fn: () => Promise<void>): Promise<void> {
  await db.exec("BEGIN");
  try {
    await fn();
  } finally {
    await db.exec("ROLLBACK");
  }
}

/** Runs one statement under a savepoint; returns the error it raised, or null if it succeeded. */
export async function tryStatement(db: Db, sql: string, params: unknown[] = []): Promise<DbError | null> {
  await db.exec("SAVEPOINT try_stmt");
  try {
    await db.query(sql, params);
    await db.exec("RELEASE SAVEPOINT try_stmt");
    return null;
  } catch (err) {
    await db.exec("ROLLBACK TO SAVEPOINT try_stmt");
    const e = err as { code?: string; constraint?: string; message?: string };
    return { code: e.code, constraint: e.constraint, message: e.message ?? String(err) };
  }
}

export const SQLSTATE = {
  uniqueViolation: "23505",
  foreignKeyViolation: "23503",
  checkViolation: "23514",
  notNullViolation: "23502",
  restrictViolation: "23001",
  insufficientPrivilege: "42501",
} as const;

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

export interface Fixture {
  e1: number;
  e2: number;
  c1: number; // candidate of e1
  c2: number; // candidate of e2
  t1: number; // station of e1
  t2: number; // station of e2
  v1: number; // voter enrolled in e1
  v2: number; // voter enrolled in e1 and e2
}

/** Two elections, each with a candidate and a station, and two voters enrolled in e1 (v2 also in e2). */
export async function seedFixture(db: Db): Promise<Fixture> {
  const one = async (sql: string, params: unknown[] = []) => {
    const rows = await db.query<{ id: string | number }>(sql, params);
    return Number(rows[0]!.id);
  };
  const tag = randomBytes(3).toString("hex");
  const e1 = await one(`INSERT INTO elections (code, name, year) VALUES ($1, 'E1', 2026) RETURNING id`, [`E1-${tag}`]);
  const e2 = await one(`INSERT INTO elections (code, name, year) VALUES ($1, 'E2', 2026) RETURNING id`, [`E2-${tag}`]);
  const c1 = await one(`INSERT INTO candidates (election_id, number, name) VALUES ($1, 1, 'C1') RETURNING id`, [e1]);
  const c2 = await one(`INSERT INTO candidates (election_id, number, name) VALUES ($1, 1, 'C2') RETURNING id`, [e2]);
  const tps = `INSERT INTO tps (election_id, code, name, location, voting_date, open_time, close_time)
               VALUES ($1, $2, 'T', 'L', '2026-12-21', '08:00', '16:00') RETURNING id`;
  const t1 = await one(tps, [e1, `T1-${tag}`]);
  const t2 = await one(tps, [e2, `T2-${tag}`]);
  const v1 = await one(`INSERT INTO voters (nim, name) VALUES ($1, 'V1') RETURNING id`, [`N1${tag}`]);
  const v2 = await one(`INSERT INTO voters (nim, name) VALUES ($1, 'V2') RETURNING id`, [`N2${tag}`]);
  for (const [e, v, nim] of [
    [e1, v1, `N1${tag}`],
    [e1, v2, `N2${tag}`],
    [e2, v2, `N2${tag}`],
  ] as const) {
    await db.query(`INSERT INTO election_voters (election_id, voter_id, nim) VALUES ($1, $2, $3)`, [e, v, nim]);
    await db.query(`INSERT INTO voter_status (election_id, voter_id) VALUES ($1, $2)`, [e, v]);
  }
  return { e1, e2, c1, c2, t1, t2, v1, v2 };
}

/** 2026-12-20T17:00:00Z is midnight of 2026-12-21 in UTC+7 (Asia/Jakarta). */
export const JAKARTA_MIDNIGHT = "2026-12-20T17:00:00Z";
