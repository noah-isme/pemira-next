/**
 * Migration runner (scripts/db/lib/migrate.mjs, scripts/db/migrate.mjs) on scratch migration directories.
 * Runs on an in-memory PGlite, and on a scratch Docker database when one is available.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openPg, openPglite, projectRoot, rolesFile, type Adapter } from "../../../scripts/db/lib/db.mjs";
import { BOOKKEEPING_TABLE, checksumOf, migrate, MigrationError } from "../../../scripts/db/lib/migrate.mjs";
import { createScratchDatabase } from "../../../scripts/db/lib/scratch-db.mjs";
import { dockerServerUrl } from "../support/db";

const tmpDirs: string[] = [];
function scratchDir(files: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-mig-"));
  tmpDirs.push(dir);
  for (const [n, sql] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), sql);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const BOOKKEEPING_FIRST = `DO $$ BEGIN
  IF to_regclass('${BOOKKEEPING_TABLE}') IS NULL THEN RAISE EXCEPTION 'bookkeeping table missing'; END IF;
END $$;
CREATE TABLE a (id int PRIMARY KEY);
`;

type Engine = { name: string; open: () => Promise<{ db: Adapter; done: () => Promise<void> }> };
const engines: Engine[] = [
  {
    name: "pglite",
    open: async () => {
      const db = await openPglite(undefined);
      return { db, done: () => db.close() };
    },
  },
];
const dockerUrl = dockerServerUrl();
if (dockerUrl) {
  engines.push({
    name: "docker",
    open: async () => {
      const s = await createScratchDatabase(dockerUrl, "pemira_migtest");
      const db = await openPg(s.url);
      return {
        db,
        done: async () => {
          await db.close();
          await s.drop();
        },
      };
    },
  });
}

describe.each(engines)("runner on $name", ({ open }) => {
  test("creates its bookkeeping table before the first migration and records a checksum per file", async () => {
    const { db, done } = await open();
    try {
      const dir = scratchDir({ "0001_a.sql": BOOKKEEPING_FIRST, "0002_b.sql": "CREATE TABLE b (id int);" });
      const r = await migrate(db, { migrationsDir: dir });
      expect(r.applied).toEqual(["0001_a.sql", "0002_b.sql"]);
      const rows = await db.query(`SELECT filename, checksum FROM ${BOOKKEEPING_TABLE} ORDER BY filename`);
      expect(rows).toEqual([
        { filename: "0001_a.sql", checksum: checksumOf(BOOKKEEPING_FIRST) },
        { filename: "0002_b.sql", checksum: checksumOf("CREATE TABLE b (id int);") },
      ]);
      expect((await db.query(`SELECT relrowsecurity FROM pg_class WHERE oid = '${BOOKKEEPING_TABLE}'::regclass`))[0].relrowsecurity).toBe(true);
      // Re-running applies nothing.
      expect((await migrate(db, { migrationsDir: dir })).applied).toEqual([]);
    } finally {
      await done();
    }
  });

  test("refuses when an applied migration's checksum differs, and applies nothing else", async () => {
    const { db, done } = await open();
    try {
      const dir = scratchDir({ "0001_a.sql": "CREATE TABLE a (id int);" });
      await migrate(db, { migrationsDir: dir });
      fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id bigint);");
      fs.writeFileSync(path.join(dir, "0002_b.sql"), "CREATE TABLE b (id int);");
      await expect(migrate(db, { migrationsDir: dir })).rejects.toThrow(/checksum mismatch for applied migration 0001_a\.sql/);
      expect((await db.query("SELECT to_regclass('public.b') IS NULL AS absent"))[0].absent).toBe(true);
    } finally {
      await done();
    }
  });

  test("refuses when an applied migration is missing or a pending one sorts before an applied one", async () => {
    const { db, done } = await open();
    try {
      const dir = scratchDir({ "0001_a.sql": "SELECT 1;", "0003_c.sql": "SELECT 3;" });
      await migrate(db, { migrationsDir: dir });
      fs.writeFileSync(path.join(dir, "0002_b.sql"), "SELECT 2;");
      await expect(migrate(db, { migrationsDir: dir })).rejects.toThrow(/0002_b\.sql sorts before the already applied 0003_c\.sql/);
      fs.rmSync(path.join(dir, "0002_b.sql"));
      fs.rmSync(path.join(dir, "0001_a.sql"));
      await expect(migrate(db, { migrationsDir: dir })).rejects.toThrow(/applied migration 0001_a\.sql is missing/);
    } finally {
      await done();
    }
  });

  test("a failing migration leaves neither its objects nor its bookkeeping row", async () => {
    const { db, done } = await open();
    try {
      const dir = scratchDir({ "0001_a.sql": "CREATE TABLE a (id int);\nSELECT * FROM no_such_table;" });
      await expect(migrate(db, { migrationsDir: dir })).rejects.toThrow(/0001_a\.sql failed/);
      expect((await db.query("SELECT to_regclass('public.a') IS NULL AS absent"))[0].absent).toBe(true);
      expect(await db.query(`SELECT * FROM ${BOOKKEEPING_TABLE}`)).toEqual([]);
    } finally {
      await done();
    }
  });

  test("applies the local role bootstrap only on a fresh database, before the bookkeeping table", async () => {
    const { db, done } = await open();
    try {
      const dir = scratchDir({ "0001_a.sql": "SELECT 1;" });
      const first = await migrate(db, { migrationsDir: dir, rolesFile, applyLocalRoles: true });
      expect(first.rolesApplied).toBe(true);
      // The bootstrap's default privileges applied to the bookkeeping table (0001_init.sql revokes them later).
      const grants = await db.query(
        `SELECT count(*)::int AS n FROM information_schema.role_table_grants WHERE table_name = 'pemira_schema_migrations' AND grantee IN ('anon','authenticated','service_role')`,
      );
      expect(grants[0].n).toBeGreaterThan(0);
      fs.writeFileSync(path.join(dir, "0002_b.sql"), "SELECT 2;");
      expect((await migrate(db, { migrationsDir: dir, rolesFile, applyLocalRoles: true })).rolesApplied).toBe(false);
    } finally {
      await done();
    }
  });
});

describe("file rules", () => {
  test("psql meta-commands are refused", async () => {
    const db = await openPglite(undefined);
    try {
      const dir = scratchDir({ "0001_a.sql": "\\set ON_ERROR_STOP on\nSELECT 1;" });
      await expect(migrate(db, { migrationsDir: dir })).rejects.toThrow(/psql meta-command/);
    } finally {
      await db.close();
    }
  });
  test("file names must be NNNN_lower_snake.sql and numbers unique", async () => {
    const db = await openPglite(undefined);
    try {
      await expect(migrate(db, { migrationsDir: scratchDir({ "1_bad.sql": "SELECT 1;" }) })).rejects.toThrow(MigrationError);
      await expect(migrate(db, { migrationsDir: scratchDir({ "0001_a.sql": "SELECT 1;", "0001_b.sql": "SELECT 1;" }) })).rejects.toThrow(/share the number/);
    } finally {
      await db.close();
    }
  });
  test("the checksum ignores CRLF line endings (a Windows checkout does not look changed)", () => {
    expect(checksumOf("SELECT 1;\r\nSELECT 2;\r\n")).toBe(checksumOf("SELECT 1;\nSELECT 2;\n"));
  });
});

describe("CLI", () => {
  test("pnpm db:migrate exits 1 with the checksum message when an applied file changed", () => {
    const dir = scratchDir({ "0001_a.sql": "CREATE TABLE a (id int);" });
    const data = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-pgl-"));
    tmpDirs.push(data);
    const run = () =>
      execFileSync(process.execPath, ["scripts/db/migrate.mjs", "--pglite", path.join(data, "d"), "--dir", dir, "--no-local-roles"], {
        cwd: projectRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, DATABASE_URL: "", PGHOST: "" },
      });
    expect(run()).toMatch(/1 applied/);
    fs.writeFileSync(path.join(dir, "0001_a.sql"), "CREATE TABLE a (id int, x int);");
    let err: { status?: number; stderr?: string } = {};
    try {
      run();
    } catch (e) {
      err = e as typeof err;
    }
    expect(err.status).toBe(1);
    expect(err.stderr).toMatch(/checksum mismatch for applied migration 0001_a\.sql/);
  });
});
