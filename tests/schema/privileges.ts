// C9: after the local bootstrap has granted what Supabase grants, the API roles anon, authenticated
// and service_role can select, insert into or execute nothing in public: not the tables of 0001, not
// the runner's bookkeeping table, and not an object created by a later (scratch) migration.

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../../scripts/db/lib/migrate.mjs";
import { MIGRATIONS_DIR, ROLES_SQL, RUNNER_TABLE, SQLSTATE, bootstrapAndMigrate, inRollback, tryStatement, type Db, type DbError } from "./helpers";

export const API_ROLES = ["anon", "authenticated", "service_role"] as const;
type Role = (typeof API_ROLES)[number];

const SCRATCH_MIGRATION = `
CREATE TABLE public.scratch_later (id serial PRIMARY KEY, note text);
CREATE SEQUENCE public.scratch_later_seq;
CREATE FUNCTION public.scratch_later_fn() RETURNS integer LANGUAGE sql SET search_path = public AS 'SELECT 1';
`;

interface Objects {
  tables: string[];
  sequences: string[];
  functions: string[]; // regprocedure text
}

async function objects(db: Db): Promise<Objects> {
  const rel = await db.query<{ relname: string; relkind: string }>(
    `SELECT c.relname, c.relkind::text AS relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'S') ORDER BY 1`,
  );
  const fns = await db.query<{ sig: string }>(
    `SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' ORDER BY 1`,
  );
  return {
    tables: rel.filter((r) => r.relkind !== "S").map((r) => r.relname),
    sequences: rel.filter((r) => r.relkind === "S").map((r) => r.relname),
    functions: fns.map((f) => f.sig),
  };
}

/** Runs one statement as role, under a savepoint that is always rolled back (role included). */
async function asRole(db: Db, role: Role, sql: string): Promise<DbError | null> {
  await db.exec("SAVEPOINT as_role");
  try {
    await db.exec(`SET LOCAL ROLE ${role}`);
    await db.query(sql);
    return null;
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return { code: e.code, message: e.message ?? String(err) };
  } finally {
    await db.exec("ROLLBACK TO SAVEPOINT as_role");
  }
}

async function privilegeFlags(db: Db, role: Role, o: Objects): Promise<string[]> {
  const granted: string[] = [];
  for (const t of o.tables) {
    const r = await db.query<Record<string, boolean>>(
      `SELECT has_table_privilege($1, $2, 'SELECT') AS s, has_table_privilege($1, $2, 'INSERT') AS i,
              has_table_privilege($1, $2, 'UPDATE') AS u, has_table_privilege($1, $2, 'DELETE') AS d,
              has_table_privilege($1, $2, 'TRUNCATE') AS t, has_table_privilege($1, $2, 'REFERENCES') AS r,
              has_table_privilege($1, $2, 'TRIGGER') AS g`,
      [role, `public.${t}`],
    );
    for (const [k, v] of Object.entries(r[0]!)) if (v) granted.push(`${t}:${k}`);
  }
  for (const s of o.sequences) {
    const r = await db.query<Record<string, boolean>>(
      `SELECT has_sequence_privilege($1, $2, 'USAGE') AS u, has_sequence_privilege($1, $2, 'SELECT') AS s,
              has_sequence_privilege($1, $2, 'UPDATE') AS w`,
      [role, `public.${s}`],
    );
    for (const [k, v] of Object.entries(r[0]!)) if (v) granted.push(`${s}:${k}`);
  }
  for (const f of o.functions) {
    const r = await db.query<{ x: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS x`, [role, f]);
    if (r[0]!.x) granted.push(`${f}:execute`);
  }
  return granted;
}

async function attempts(db: Db, role: Role, o: Objects): Promise<string[]> {
  const succeeded: string[] = [];
  const denied = (e: DbError | null) => e?.code === SQLSTATE.insufficientPrivilege;
  for (const t of o.tables) {
    if (!denied(await asRole(db, role, `SELECT * FROM public.${t} LIMIT 1`))) succeeded.push(`${t}:select`);
    if (!denied(await asRole(db, role, `INSERT INTO public.${t} DEFAULT VALUES`))) succeeded.push(`${t}:insert`);
    if (!denied(await asRole(db, role, `UPDATE public.${t} SET ${await firstColumn(db, t)} = ${await firstColumn(db, t)}`)))
      succeeded.push(`${t}:update`);
    if (!denied(await asRole(db, role, `DELETE FROM public.${t}`))) succeeded.push(`${t}:delete`);
  }
  for (const s of o.sequences) {
    if (!denied(await asRole(db, role, `SELECT nextval('public.${s}')`))) succeeded.push(`${s}:nextval`);
  }
  for (const f of o.functions) {
    const name = f.replace(/\(.*\)$/, "");
    if (!denied(await asRole(db, role, `SELECT ${name}()`))) succeeded.push(`${f}:call`);
  }
  if (!denied(await asRole(db, role, `CREATE TABLE public.role_probe (x int)`))) succeeded.push("schema:create");
  return succeeded;
}

const firstColumnCache = new Map<string, string>();
async function firstColumn(db: Db, table: string): Promise<string> {
  if (!firstColumnCache.has(table)) {
    const r = await db.query<{ a: string }>(
      `SELECT quote_ident(attname) AS a FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum LIMIT 1`,
      [`public.${table}`],
    );
    firstColumnCache.set(table, r[0]!.a);
  }
  return firstColumnCache.get(table)!;
}

export function definePrivilegeSuite(engine: string, open: () => Promise<Db>): void {
  describe(`API roles can touch nothing in public on ${engine} (C9)`, () => {
    let db: Db;
    let beforeMigrations: Record<Role, string[]>;
    let defaultAclBefore: number;

    beforeAll(async () => {
      db = await open();
      await bootstrapAndMigrate(db, { migrations: false });
      // What the bootstrap granted, before any migration ran.
      const o = await objects(db);
      beforeMigrations = {} as Record<Role, string[]>;
      for (const r of API_ROLES) beforeMigrations[r] = await privilegeFlags(db, r, o);
      const acl = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
         WHERE n.nspname = 'public' AND d.defaclrole = 'postgres'::regrole
           AND EXISTS (SELECT 1 FROM unnest(d.defaclacl) a WHERE a::text LIKE 'anon=%')`,
      );
      defaultAclBefore = acl[0]!.n;
      // Second runner call: the database is no longer fresh, so the bootstrap is not repeated.
      await bootstrapAndMigrate(db);
    }, 120_000);

    afterAll(async () => {
      await db?.close();
    });

    it("the bootstrap granted what Supabase grants before 0001 ran", () => {
      for (const r of API_ROLES) {
        expect(beforeMigrations[r], r).toEqual(expect.arrayContaining([`${RUNNER_TABLE}:s`, `${RUNNER_TABLE}:i`]));
      }
      // Default privileges for tables, sequences and functions created later by postgres.
      expect(defaultAclBefore).toBe(3);
    });

    for (const role of API_ROLES) {
      it(`${role} holds no privilege on any table, sequence or function after the migrations`, async () => {
        const o = await objects(db);
        expect(o.tables).toContain(RUNNER_TABLE);
        expect(o.tables.length).toBeGreaterThan(20);
        expect(await privilegeFlags(db, role, o)).toEqual([]);
      });

      it(`${role} under SET ROLE is refused every select, insert, update, delete, nextval, call and create`, async () => {
        const o = await objects(db);
        await inRollback(db, async () => {
          expect(await attempts(db, role, o)).toEqual([]);
          const who = await db.query<{ u: string }>(`SELECT current_user AS u`);
          expect(who[0]!.u).toBe("postgres");
        });
      });
    }

    it("objects created by a scratch second migration, applied by the runner, are equally inaccessible", async () => {
      const dir = mkdtempSync(join(tmpdir(), "pemira-scratch-migrations-"));
      try {
        for (const f of readdirSync(MIGRATIONS_DIR)) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
        writeFileSync(join(dir, "9999_scratch_later.sql"), SCRATCH_MIGRATION);
        const r = await migrate(
          { engine: db.engine === "pglite" ? "pglite" : "postgres", exec: (q: string) => db.exec(q), query: (q: string, p?: unknown[]) => db.query(q, p) },
          { migrationsDir: dir, rolesFile: ROLES_SQL, applyLocalRoles: true },
        );
        expect(r.applied).toEqual(["9999_scratch_later.sql"]);
        expect(r.rolesApplied).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const all = await objects(db);
      const scratch: Objects = {
        tables: all.tables.filter((t) => t.startsWith("scratch_later")),
        sequences: all.sequences.filter((s) => s.startsWith("scratch_later")),
        functions: all.functions.filter((f) => f.startsWith("scratch_later")),
      };
      expect(scratch.tables).toEqual(["scratch_later"]);
      expect(scratch.sequences.sort()).toEqual(["scratch_later_id_seq", "scratch_later_seq"]);
      expect(scratch.functions).toEqual(["scratch_later_fn()"]);
      await inRollback(db, async () => {
        for (const role of API_ROLES) {
          expect(await privilegeFlags(db, role, scratch), role).toEqual([]);
          expect(await attempts(db, role, scratch), role).toEqual([]);
        }
        // Sanity: postgres itself can use them.
        expect(await tryStatement(db, `INSERT INTO public.scratch_later (note) VALUES ('ok')`)).toBeNull();
        expect(await db.query(`SELECT public.scratch_later_fn() AS x`)).toEqual([{ x: 1 }]);
      });
    });
  });
}

/** 0001 ends with a DO block that fails the migration if any API role still holds a privilege in public. */
export function defineLeftoverPrivilegeGuardSuite(engine: string, open: () => Promise<Db>): void {
  describe(`0001 refuses to finish while an API role keeps a privilege, on ${engine} (C9)`, () => {
    const full = readFileSync(join(MIGRATIONS_DIR, "0001_init.sql"), "utf8");
    const cases: [string, string, RegExp][] = [
      ["table revoke removed", "REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated, service_role;", /role anon still holds privileges in public: table /],
      ["sequence revoke removed", "REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, service_role;", /still holds privileges in public: sequence /],
      ["PUBLIC execute revoke removed", "REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;", /still holds privileges in public: function /],
      ["schema CREATE revoke removed", "REVOKE CREATE ON SCHEMA public FROM anon, authenticated, service_role;", /CREATE on schema public/],
    ];
    for (const [name, line, expected] of cases) {
      it(name, async () => {
        expect(full).toContain(line);
        const db = await open();
        try {
          await db.exec(readFileSync(ROLES_SQL, "utf8"));
          // The bootstrap, like Supabase, gives the API roles no CREATE; a project that had it must be caught too.
          await db.exec("GRANT CREATE ON SCHEMA public TO anon, authenticated, service_role");
          let message = "";
          try {
            await db.exec(full.replace(line, ""));
          } catch (e) {
            message = (e as Error).message;
          }
          expect(message).toMatch(expected);
        } finally {
          await db.close();
        }
      });
    }
  });
}
