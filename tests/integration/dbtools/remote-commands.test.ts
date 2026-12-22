/**
 * The *:remote commands of plan step 12, rehearsed against Docker Postgres through the code that runs on the
 * Supabase project: refusals of db:reset:remote and test:pooler, the migration path without the role bootstrap,
 * drift against a Docker catalog, the inspection. Needs PEMIRA_TEST_DATABASE_URL (Docker leg); skipped otherwise.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { migrationsDir, openPg, projectRoot, rolesFile, type Adapter } from "../../../scripts/db/lib/db.mjs";
import { appliedMigrations, migrate } from "../../../scripts/db/lib/migrate.mjs";
import { listPublicObjects } from "../../../scripts/db/lib/public-objects.mjs";
import { readOnly, RefusedError } from "../../../scripts/db/lib/remote-cli.mjs";
import { apiRolePrivileges, publicTables } from "../../../scripts/db/lib/api-access.mjs";
import { createScratchDatabase } from "../../../scripts/db/lib/scratch-db.mjs";
import { AUTO_OPEN_STATUSES } from "../../../scripts/db/lib/voting-guard.mjs";
import { AUTO_OPEN_FROM } from "../../../src/server/election/phase";
import { driftRemote } from "../../../scripts/db/drift-remote.mjs";
import { inspectRemote } from "../../../scripts/db/inspect-remote.mjs";
import { migrateRemote } from "../../../scripts/db/migrate-remote.mjs";
import { PHRASE, PHRASE_DESTROY_VOTES, resetRemote } from "../../../scripts/db/reset-remote.mjs";
import { dockerServerUrl } from "../support/db";

const dockerUrl = dockerServerUrl();
const quiet = () => {};

test("the guard's auto-open statuses are the app's", () => {
  expect([...AUTO_OPEN_STATUSES].sort()).toEqual([...AUTO_OPEN_FROM].sort());
});

describe.runIf(dockerUrl)("remote commands, rehearsed on Docker", () => {
  let url: string;
  let db: Adapter;
  let drop: () => Promise<void>;

  /** A database in the state of a new Supabase project: API roles and default grants, nothing in public. */
  async function freshProject() {
    const s = await createScratchDatabase(dockerUrl!, "pemira_remote");
    const c = await openPg(s.url);
    await c.exec(fs.readFileSync(rolesFile, "utf8"));
    return { url: s.url, db: c as Adapter, drop: s.drop };
  }

  /** Runs a command as a person would, with --rehearse-local. */
  function cli(args: string[], input = "", databaseUrl = url, extra: Record<string, string> = {}) {
    const r = spawnSync(process.execPath, args, { cwd: projectRoot, encoding: "utf8", input, env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_URL: databaseUrl, ...extra } as unknown as NodeJS.ProcessEnv });
    return { status: r.status, out: r.stdout + r.stderr };
  }
  const RESET = ["scripts/db/reset-remote.mjs", "--rehearse-local"];
  const POOLER = ["--conditions=react-server", "--import", "tsx", "scripts/db/pooler-remote.mts", "--rehearse-local"];

  const ELECTION = "INSERT INTO elections (id, code, name, year, status, voting_start_at, voting_end_at, sealed_at) VALUES (1, 'E1', 'E', 2026,";
  const OPEN = `${ELECTION} 'VOTING_OPEN', now() - interval '1 hour', now() + interval '1 hour', NULL)`;
  const DUE = `${ELECTION} 'CAMPAIGN', now() - interval '1 hour', now() + interval '1 hour', NULL)`;
  const PLANNED = `${ELECTION} 'CAMPAIGN', now() + interval '1 hour', now() + interval '2 hours', NULL)`;
  const CLOSED = `${ELECTION} 'VOTING_CLOSED', now() - interval '2 hours', now() - interval '1 hour', NULL)`;
  const VOTE = `INSERT INTO candidates (id, election_id, number, name) VALUES (1, 1, 1, 'A');
    INSERT INTO votes (election_id, candidate_id, token_hash, channel, cast_at) VALUES (1, 1, 'h', 'ONLINE', '2026-01-01T00:00:00+07:00')`;
  const SEAL = "UPDATE elections SET sealed_at = now() WHERE id = 1";

  beforeAll(async () => {
    ({ url, db, drop } = await freshProject());
    await migrateRemote(db, { apply: true, say: quiet });
  });
  afterAll(async () => {
    await db?.close();
    await drop?.();
  });
  beforeEach(async () => {
    await db.exec("TRUNCATE elections CASCADE");
  });

  describe("refusals, same rules for both commands", () => {
    const refused: [string, string[], RegExp][] = [
      ["an election with voting open", [OPEN], /1 election\(s\) have voting open/],
      ["an election the next read would open", [DUE], /1 election\(s\) have voting open/],
      ["an unsealed vote", [CLOSED, VOTE], /1 vote row\(s\) exist/],
      ["a sealed vote", [CLOSED, VOTE, SEAL], /1 vote row\(s\) exist/],
    ];
    test.each(refused)("%s", async (_what, setup, reason) => {
      for (const sql of setup) await db.exec(sql);
      const reset = cli(RESET, `${PHRASE}\n`);
      expect(reset.status).toBe(3);
      expect(reset.out).toMatch(/REFUSED: will not reset the database/);
      expect(reset.out).toMatch(reason);
      expect(reset.out).not.toContain("to continue"); // refused before the phrase is even asked for
      const pooler = cli(POOLER);
      expect(pooler.status).toBe(3);
      expect(pooler.out).toMatch(/REFUSED: will not run the pooler suite/);
      expect(pooler.out).toMatch(reason);
      expect(pooler.out).not.toMatch(/ok {3}/);
      expect((await db.query("SELECT count(*)::int AS n FROM elections"))[0].n).toBe(1);
    });

    test("a wrong phrase, no phrase, and the plain phrase when votes are to be destroyed", async () => {
      await db.exec(PLANNED);
      for (const input of ["yes\n", ""]) {
        const r = cli(RESET, input);
        expect(r.status).toBe(3);
        expect(r.out).toMatch(/phrase was not typed; nothing was changed/);
      }
      await db.exec("TRUNCATE elections CASCADE");
      await db.exec(OPEN);
      const r = cli([...RESET, "--destroy-votes"], `${PHRASE}\n`);
      expect(r.status).toBe(3);
      expect(r.out).toMatch(/WARNING, lifted by --destroy-votes: 1 election/);
      expect((await db.query("SELECT count(*)::int AS n FROM elections"))[0].n).toBe(1);
    });

    test("voting that opens, or a table that appears, while the prompt waits", async () => {
      const other = await openPg(url);
      try {
        const during = (sql: string) => async (phrase: string) => {
          await other.exec(sql);
          return phrase;
        };
        await expect(resetRemote(db, { ask: during(OPEN), say: quiet })).rejects.toThrow(/voting open/);
        await db.exec("TRUNCATE elections CASCADE");
        await expect(resetRemote(db, { ask: during("CREATE TABLE intruder (id int)"), say: quiet })).rejects.toThrow(/changed while the prompt waited/);
        await db.exec("DROP TABLE intruder");
        expect((await db.query("SELECT to_regclass('public.votes') IS NOT NULL AS kept"))[0].kept).toBe(true);
      } finally {
        await other.close();
      }
    });

    test("a database this app's runner did not make, or an object of another owner; --destroy-votes lifts neither", async () => {
      const f = await freshProject();
      const other = await openPg(f.url);
      const flags = { destroyVotes: true, say: quiet };
      try {
        // A foreign database that even has an app-like shape.
        await f.db.exec("CREATE TABLE elections (id int); CREATE TABLE votes (id int)");
        for (const args of [RESET, [...RESET, "--destroy-votes"]]) {
          const r = cli(args, `${PHRASE_DESTROY_VOTES}\n`, f.url);
          expect(r.status).toBe(3);
          expect(r.out).toMatch(/REFUSED: .*no migration bookkeeping table/);
          expect(r.out).not.toContain("to continue");
        }
        expect(await listPublicObjects(f.db)).toHaveLength(2);
        await f.db.exec("DROP TABLE elections, votes");
        await migrateRemote(f.db, { apply: true, say: quiet });

        const during = (sql: string) => async (phrase: string) => {
          await other.exec(sql);
          return phrase;
        };
        // The same two, appearing while the prompt waits.
        await expect(resetRemote(f.db, { ...flags, ask: during("ALTER TABLE pemira_schema_migrations RENAME TO hidden") })).rejects.toThrow(/no migration bookkeeping table/);
        await f.db.exec("ALTER TABLE hidden RENAME TO pemira_schema_migrations");
        const foreign = "CREATE FUNCTION public.theirs() RETURNS int LANGUAGE sql AS 'SELECT 1'; ALTER FUNCTION public.theirs() OWNER TO pg_database_owner";
        await expect(resetRemote(f.db, { ...flags, ask: during(foreign) })).rejects.toThrow(/not owned by postgres: FUNCTION public\.theirs\(\)/);
        // And present from the start: refused before the phrase is asked for.
        const before = cli([...RESET, "--destroy-votes"], `${PHRASE_DESTROY_VOTES}\n`, f.url);
        expect(before.status).toBe(3);
        expect(before.out).toMatch(/not owned by postgres/);
        expect(before.out).not.toContain("to continue");
        expect((await f.db.query("SELECT to_regclass('public.votes') IS NOT NULL AS kept"))[0].kept).toBe(true);
      } finally {
        await other.close();
        await f.db.close();
        await f.drop();
      }
    });

    test("a mistyped flag", () => {
      const r = cli([...RESET, "--destroy-vote"], `${PHRASE}\n`);
      expect(r.status).toBe(2);
      expect(r.out).toMatch(/unexpected option --destroy-vote/);
    });

    test("without --rehearse-local a local database is refused, and a rehearsal refuses a remote one", () => {
      // The remote value never resolves: .invalid is reserved, and the host policy refuses before connecting.
      const local = cli(["scripts/db/reset-remote.mjs"], `${PHRASE}\n`, url, { SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co" });
      expect(local.status).toBe(2);
      expect(local.out).toMatch(/do not name the same project/);
      // Blank, not absent: otherwise the script takes the value of this checkout's .env.local, if there is one.
      expect(cli(["scripts/db/reset-remote.mjs"], `${PHRASE}\n`, url, { SUPABASE_URL: " " }).out).toMatch(/SUPABASE_URL is not set/);
      const remote = cli(RESET, `${PHRASE}\n`, "postgres://postgres.abcdefghijklmnopqrst:secretpw@pooler.invalid:6543/postgres");
      expect(remote.status).toBe(2);
      expect(remote.out).toMatch(/needs DATABASE_URL to name a local host/);
      for (const v of ["secretpw", "pooler.invalid", "abcdefghijklmnopqrst"]) expect(remote.out).not.toContain(v);
    });

    test("connection errors carry neither host nor password", () => {
      const u = new URL(url);
      u.password = "wrong-password";
      const auth = cli(RESET, "", u.toString());
      expect(auth.status).toBe(2);
      expect(auth.out).toMatch(/28P01: password authentication failed/);
      u.port = "9";
      const down = cli(POOLER, "", u.toString());
      expect(down.status).toBe(2);
      for (const v of ["wrong-password", "127.0.0.1"]) expect(auth.out + down.out).not.toContain(v);
    });
  });

  test("the reset prints what it drops, drops it, and migrates again without the role bootstrap", async () => {
    await db.exec(PLANNED);
    await db.exec("CREATE SCHEMA IF NOT EXISTS keepme; CREATE TABLE IF NOT EXISTS keepme.t (id int)");
    const before = await listPublicObjects(db);
    const r = cli(RESET, `${PHRASE}\n`);
    expect(r.out).toMatch(/TABLE public\.elections \(1 rows\)/);
    expect(r.out).toContain(`Target: local rehearsal. Type "${PHRASE}" to continue`);
    expect(r.out).toMatch(/values from shell: DATABASE_URL; \.env\.local: none/);
    expect(r.out.indexOf("TABLE public.votes")).toBeLessThan(r.out.indexOf("to continue"));
    expect(r.status).toBe(0);
    expect(r.out).toMatch(/migration\(s\) applied/);
    expect(await listPublicObjects(db)).toEqual(before);
    expect((await db.query("SELECT count(*)::int AS n FROM elections"))[0].n).toBe(0);
    expect((await db.query("SELECT to_regclass('keepme.t') IS NOT NULL AS kept"))[0].kept).toBe(true);
    await db.exec("DROP SCHEMA keepme CASCADE");
  });

  test("--destroy-votes with its own phrase resets a database holding votes", async () => {
    for (const sql of [CLOSED, VOTE]) await db.exec(sql);
    const r = cli([...RESET, "--destroy-votes"], `${PHRASE_DESTROY_VOTES}\n`);
    expect(r.status).toBe(0);
    expect((await db.query("SELECT count(*)::int AS n FROM votes"))[0].n).toBe(0);
  });

  test("an object outside public that depends on public stops the reset, and nothing is dropped", async () => {
    await db.exec("CREATE SCHEMA dep; CREATE VIEW dep.v AS SELECT id FROM public.elections");
    await expect(resetRemote(db, { ask: async (p) => p, say: quiet })).rejects.toThrow(/depend/);
    expect((await db.query("SELECT to_regclass('public.votes') IS NOT NULL AS kept"))[0].kept).toBe(true);
    await db.exec("DROP SCHEMA dep CASCADE");
  });

  test("test:pooler passes every case and leaves nothing behind", async () => {
    const before = await listPublicObjects(db);
    const r = cli(POOLER);
    expect(r.out).toMatch(/all 5 cases passed/);
    expect(r.status).toBe(0);
    expect(await listPublicObjects(db)).toEqual(before);
  }, 60_000);

  describe("db:drift:remote", () => {
    test("no difference after migrating without the bootstrap, nor after a reset", async () => {
      const { diffs, versions } = await driftRemote(db, { dockerUrl });
      expect(versions.a).not.toMatch(/PGlite/);
      expect(diffs).toEqual([]);
    });
    test.each([
      ["a privilege", "GRANT SELECT ON elections TO anon", "REVOKE SELECT ON elections FROM anon", "privileges"],
      ["a default privilege of postgres", "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO anon", "ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE SELECT ON TABLES FROM anon", "defaultPrivileges"],
      ["a row-level-security flag", "ALTER TABLE elections DISABLE ROW LEVEL SECURITY", "ALTER TABLE elections ENABLE ROW LEVEL SECURITY", "tables"],
      ["an extra table", "CREATE TABLE extra (id int)", "DROP TABLE extra", "tables"],
    ])("reports %s", async (_what, change, undo, section) => {
      await db.exec(change);
      try {
        expect((await driftRemote(db, { dockerUrl })).diffs.map((d) => d.section)).toContain(section);
      } finally {
        await db.exec(undo);
      }
    });
    test("extensions outside public are the platform's; default privileges of supabase_admin, and of no other role, are listed apart", async () => {
      const grant = (role: string) => `CREATE ROLE ${role}; ALTER DEFAULT PRIVILEGES FOR ROLE ${role} IN SCHEMA public GRANT ALL ON TABLES TO anon;`;
      await db.exec(`CREATE SCHEMA ext; CREATE EXTENSION pgcrypto SCHEMA ext; ${grant("supabase_admin")} ${grant("supabase_admin_probe")}`);
      try {
        const { diffs, platform } = await driftRemote(db, { dockerUrl });
        expect(platform.map((d) => d.key)).toEqual(["supabase_admin in public on r"]);
        expect(diffs.map((d) => d.key)).toEqual(["supabase_admin_probe in public on r"]);
      } finally {
        await db.exec("DROP OWNED BY supabase_admin, supabase_admin_probe; DROP ROLE supabase_admin, supabase_admin_probe; DROP SCHEMA ext CASCADE");
      }
    });
  });

  test("the API roles hold nothing in public, and a grant to PUBLIC would be seen", async () => {
    expect(await apiRolePrivileges(db)).toEqual([]);
    expect((await publicTables(db)).every((t) => t.key)).toBe(true);
    await db.exec("GRANT SELECT ON elections TO PUBLIC");
    expect(await apiRolePrivileges(db)).toContain("anon: SELECT on table elections");
    await db.exec("REVOKE SELECT ON elections FROM PUBLIC");
  });

  test("reads run in a transaction the server keeps read-only", async () => {
    await expect(readOnly(db, () => db.exec("CREATE TABLE nope (id int)"))).rejects.toMatchObject({ code: "25006" });
  });

  describe("a new project", () => {
    let p: Awaited<ReturnType<typeof freshProject>>;
    beforeEach(async () => {
      p = await freshProject();
      return async () => {
        await p.db.close();
        await p.drop();
      };
    });

    test("migrating is read-only without --apply, then applies everything through the CLI", async () => {
      const dry = cli(["scripts/db/migrate-remote.mjs", "--rehearse-local"], "", p.url);
      expect(dry.status).toBe(0);
      expect(dry.out).toMatch(/pending: 0001_init\.sql/);
      expect(await listPublicObjects(p.db)).toEqual([]);
      const wet = cli(["scripts/db/migrate-remote.mjs", "--rehearse-local", "--apply"], "", p.url);
      expect(wet.status).toBe(0);
      expect((await appliedMigrations(p.db)).map((r) => r.filename)).toEqual(fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort());
    });

    test("migrating refuses a public schema that something else filled", async () => {
      await p.db.exec("CREATE TABLE somebody (id int)");
      await expect(migrateRemote(p.db, { apply: true, say: quiet })).rejects.toThrow(RefusedError);
      expect(await appliedMigrations(p.db)).toEqual([]);
    });

    test("--bootstrap-only shows how the project's grants differ from db/local/roles.sql", async () => {
      expect((await driftRemote(p.db, { dockerUrl, bootstrapOnly: true })).diffs).toEqual([]);
      await p.db.exec("GRANT CREATE ON SCHEMA public TO anon");
      const { diffs } = await driftRemote(p.db, { dockerUrl, bootstrapOnly: true });
      expect(diffs.map((d) => `${d.section} ${d.key}`)).toEqual(["privileges schema public"]);
      await migrate(p.db, { migrationsDir });
      await expect(driftRemote(p.db, { dockerUrl, bootstrapOnly: true })).rejects.toThrow(/no migration applied/);
    });

    test("the inspection names tables, counts and buckets, never contents, and flags what is not Supabase's", async () => {
      await p.db.exec(`CREATE SCHEMA auth; CREATE TABLE auth.users (email text); INSERT INTO auth.users VALUES ('someone@example.com');
        CREATE SCHEMA storage; CREATE TABLE storage.buckets (id text, public boolean); CREATE TABLE storage.objects (bucket_id text, name text);
        INSERT INTO storage.buckets VALUES ('pemira-media', true), ('old-files', false); INSERT INTO storage.objects VALUES ('old-files', 'private-name.pdf'), ('old-files', 'b')`);
      const own = ["pemira-media"];
      const a = await inspectRemote(p.db, { ownBuckets: own });
      expect(a.markdown).toMatch(/^PostgreSQL version: 17/);
      expect(a.markdown).toContain("| auth | Supabase | users | 1 |");
      expect(a.markdown).toContain("| old-files | private | 2 |");
      expect(a.markdown).toMatch(/\| postgres \| public \| tables \| anon=/);
      expect(a.markdown).not.toMatch(/someone|private-name/);
      // Before the first migration no bucket is ours, not even one with a configured name.
      expect(a.unexpected).toEqual(["bucket old-files", "bucket pemira-media"]);
      await p.db.exec("CREATE SCHEMA myschema; CREATE TABLE myschema.voters (nim text); CREATE TABLE public.stray (id int)");
      const b = await inspectRemote(p.db, { ownBuckets: own });
      expect(b.unexpected).toEqual(["schema myschema", "TABLE public.stray", "bucket old-files", "bucket pemira-media"]);
      const r = cli(["scripts/db/inspect-remote.mjs", "--rehearse-local"], "", p.url);
      expect(r.status).toBe(3);
      expect(r.out).toMatch(/STOP: /);
      await p.db.exec("DROP SCHEMA myschema CASCADE; DROP TABLE public.stray");
      await migrateRemote(p.db, { apply: true, say: quiet });
      expect((await inspectRemote(p.db, { ownBuckets: own })).unexpected).toEqual(["bucket old-files"]);
    });
  });
});
