/**
 * Migration drift check (scripts/db/lib/catalog.mjs, scripts/db/drift.mjs): PGlite (PostgreSQL 19) against
 * Docker Postgres (the target image, postgres:17). Needs a local Docker Postgres (PEMIRA_TEST_DATABASE_URL):
 * runs in the Docker leg of the CI matrix and under `pnpm test:integration:docker`; skipped otherwise.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { migrationsDir, openPg, openPglite, rolesFile, type Adapter } from "../../../scripts/db/lib/db.mjs";
import { compareDatabases, readCatalog } from "../../../scripts/db/lib/catalog.mjs";
import { migrate } from "../../../scripts/db/lib/migrate.mjs";
import { createScratchDatabase } from "../../../scripts/db/lib/scratch-db.mjs";
import { driftCheck } from "../../../scripts/db/drift.mjs";
import { dockerServerUrl } from "../support/db";

const dockerUrl = dockerServerUrl();

describe.runIf(dockerUrl)("drift check, PGlite vs Docker Postgres", () => {
  test("passes on the unmodified schema", async () => {
    const { diffs, versions } = await driftCheck(migrationsDir, dockerUrl!);
    expect(versions.a).toMatch(/PGlite/);
    expect(versions.aNum).toBeGreaterThanOrEqual(180000);
    expect(versions.bNum).toBeLessThan(180000);
    expect(diffs).toEqual([]);
  });

  test("a newer-PostgreSQL-only statement in a scratch migration fails the Docker half", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pemira-newer-"));
    try {
      // uuidv7() exists from PostgreSQL 18: PGlite (19) accepts it, postgres:17 does not.
      fs.writeFileSync(path.join(dir, "0001_newer.sql"), "CREATE TABLE newer_only (id uuid PRIMARY KEY DEFAULT uuidv7());");
      await expect(driftCheck(dir, dockerUrl!)).rejects.toThrow(/^Docker half: .*uuidv7/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("fails when one side only changes", () => {
    let a: Adapter;
    let b: Adapter;
    let dropB: () => Promise<void>;

    // Both sides: the real migrations plus an identical probe table, then each case changes one side inside a
    // transaction that is rolled back, so the cases stay independent.
    const PROBE = `CREATE TABLE drift_probe (id int PRIMARY KEY, name text NOT NULL, note text);
      CREATE INDEX drift_probe_name ON drift_probe (name);
      ALTER TABLE drift_probe ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON drift_probe FROM anon, authenticated, service_role;`;

    beforeAll(async () => {
      a = await openPglite(undefined);
      await migrate(a, { migrationsDir, rolesFile, applyLocalRoles: true });
      const s = await createScratchDatabase(dockerUrl!, "pemira_drifttest");
      dropB = s.drop;
      b = await openPg(s.url);
      await migrate(b, { migrationsDir, rolesFile, applyLocalRoles: true });
      await a.exec(PROBE);
      await b.exec(PROBE);
    });
    afterAll(async () => {
      await a?.close();
      await b?.close();
      await dropB?.();
    });

    test("baseline: identical, and the NOT NULL representation really differs underneath", async () => {
      expect((await compareDatabases(a, b)).diffs).toEqual([]);
      // PostgreSQL 18+ (PGlite) stores NOT NULL as pg_constraint rows; 17 does not. The summary folds them away.
      const nn = async (db: Adapter) =>
        Number((await db.query("SELECT count(*) AS n FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid WHERE c.relname = 'drift_probe' AND k.contype = 'n'"))[0].n);
      expect(await nn(a)).toBeGreaterThan(0);
      expect(await nn(b)).toBe(0);
      const raw = await readCatalog(b);
      expect(raw.columns.length).toBeGreaterThan(50); // the summary is about the real schema, not an empty one
    });

    const cases: [string, string, string][] = [
      ["a column type", "ALTER TABLE drift_probe ALTER COLUMN note TYPE varchar(10)", "columns"],
      ["a column's nullability", "ALTER TABLE drift_probe ALTER COLUMN note SET NOT NULL", "columns"],
      ["an added column", "ALTER TABLE drift_probe ADD COLUMN extra int", "columns"],
      ["an index", "DROP INDEX drift_probe_name", "indexes"],
      ["a constraint", "ALTER TABLE drift_probe ADD CONSTRAINT drift_probe_name_len CHECK (length(name) < 50)", "constraints"],
      ["a privilege", "GRANT SELECT ON drift_probe TO anon", "privileges"],
      ["a default privilege", "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO anon", "defaultPrivileges"],
      ["a row-level-security flag", "ALTER TABLE drift_probe DISABLE ROW LEVEL SECURITY", "tables"],
    ];

    for (const side of ["PGlite", "Docker"] as const) {
      test.each(cases)(`${side} side only: %s`, async (_what, statement, section) => {
        const db = side === "PGlite" ? a : b;
        await db.exec("BEGIN");
        try {
          await db.exec(statement);
          const { diffs } = await compareDatabases(a, b);
          expect(diffs.length).toBeGreaterThan(0);
          expect(diffs.map((d) => d.section)).toContain(section);
        } finally {
          await db.exec("ROLLBACK");
        }
      });
    }
  });
});
