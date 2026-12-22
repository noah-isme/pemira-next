/**
 * The target seed (plan step 13) loads on this engine (PGlite locally, PGlite and Docker in CI) through the
 * same runner as `pnpm db:seed`, and every seeded id the frozen goldens reference exists with the same value
 * (tests/contract/seed/golden-ids.ts; `pnpm exec tsx tests/contract/seed/golden-ids.ts` is the CLI form).
 */
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { pgliteAdapter } from "../../../scripts/db/lib/db.mjs";
import { runSeed } from "../../../scripts/db/seed.mjs";
import { collectRefs, DROPPED, missingInDatabase, readGoldenSteps, uniqueRefs } from "../../contract/seed/golden-ids";
import { TARGET_SEED, FIXTURE_PASSWORD } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const GOLDEN = path.join(__dirname, "../../contract/golden");

describe(`target seed on ${testDb().engine}`, () => {
  let seededAt: Date;
  beforeAll(async () => {
    seededAt = await loadTargetSeed();
  });

  test("every seeded id the goldens reference exists (and every 404 probe id does not)", async () => {
    const { refs, unresolved } = collectRefs(readGoldenSteps(GOLDEN));
    expect(unresolved).toEqual([]);
    const unique = uniqueRefs(refs);
    expect(unique.length).toBeGreaterThan(40);
    expect(unique.filter((r) => DROPPED.has(r.table))).toEqual([]);
    const c = await connect();
    try {
      expect(await missingInDatabase(c, refs)).toEqual([]);
    } finally {
      await c.end();
    }
  });

  test("the schema-forced differences hold: no oracle-only data, ballots carry only the day, accounts activated with scrypt", async () => {
    const c = await connect();
    try {
      const one = async (sql: string) => (await c.query(sql)).rows[0];
      expect(await one("SELECT to_regclass('public.vote_tokens') AS a, to_regclass('public.vote_stats') AS b")).toEqual({ a: null, b: null });
      const votes = (await c.query("SELECT election_id, candidate_id, channel, tps_id, token_hash, cast_at FROM votes ORDER BY token_hash")).rows;
      expect(votes.map((v) => [Number(v.election_id), Number(v.candidate_id), v.channel, v.tps_id === null ? null : Number(v.tps_id)])).toEqual([
        [6, 4, "ONLINE", null],
        [6, 4, "ONLINE", null],
        [6, 5, "TPS", 3],
      ]);
      expect(new Set(votes.map((v) => (v.cast_at as Date).toISOString())).size).toBe(1);
      // No ballot value appears on the voter side.
      const voterSide = (await c.query("SELECT cast_idempotency_key_hash FROM voter_status WHERE cast_idempotency_key_hash IS NOT NULL")).rows;
      expect(voterSide).toEqual([]);
      const accounts = (await c.query("SELECT id, role::text AS role, password_hash, activated_at FROM user_accounts ORDER BY id")).rows;
      expect(accounts.map((a) => Number(a.id))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      for (const a of accounts) {
        expect(a.password_hash).toMatch(/^\$scrypt\$ln=\d+,r=\d+,p=\d+\$/);
        expect(a.activated_at).not.toBeNull();
      }
      for (const [role, acc] of Object.entries(TARGET_SEED.accounts)) {
        expect(accounts.find((a) => Number(a.id) === acc.id)?.role).toBe(role);
      }
      const e = (await c.query("SELECT id, status::text AS status, sealed_at, voting_end_at FROM elections WHERE id IN (1, 6) ORDER BY id")).rows;
      expect(e[0]).toMatchObject({ status: "VOTING_OPEN", sealed_at: null });
      expect(e[1]).toMatchObject({ status: "RECAP", sealed_at: null });
      expect((e[1].voting_end_at as Date).getTime()).toBeLessThan(seededAt.getTime());
      const seq = await one("SELECT nextval(pg_get_serial_sequence('public.voters', 'id'))::int AS n");
      expect(seq.n).toBe(1000);
    } finally {
      await c.end();
    }
  });

  test("the fixture password verifies against a seeded hash with the app's password module", async () => {
    const { verifyPassword } = await import("@/server/auth/password");
    const c = await connect();
    try {
      const { password_hash } = (await c.query("SELECT password_hash FROM user_accounts WHERE id = 1")).rows[0];
      expect((await verifyPassword(FIXTURE_PASSWORD, password_hash)).ok).toBe(true);
    } finally {
      await c.end();
    }
  });
});

describe("pnpm db:seed's runner (runSeed) loads the same seed", () => {
  test("on a fresh in-memory PGlite with the migrations", async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const { migrate } = await import("../../../scripts/db/lib/migrate.mjs");
    const { migrationsDir, rolesFile } = await import("../../../scripts/db/lib/db.mjs");
    const db = await PGlite.create();
    try {
      const a = pgliteAdapter(db, false);
      await migrate(a, { migrationsDir, rolesFile, applyLocalRoles: true });
      const lines: string[] = [];
      await runSeed(a, (m: string) => lines.push(m));
      expect(lines[0]).toMatch(/target seed loaded/);
      expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.elections")).rows[0].n).toBe(8);
    } finally {
      await db.close();
    }
  });
});
