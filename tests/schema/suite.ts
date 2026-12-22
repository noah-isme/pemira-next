// Engine-independent schema tests (plan step 10). Registered once per engine by pglite.test.ts and
// docker.test.ts. Every test leaves the database as it found it (transactions are rolled back).

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DbError } from "./helpers";
import { columns, foreignKeys, identifyingColumns, tables, tablesWithBoth } from "./catalog";
import {
  JAKARTA_MIDNIGHT,
  ROOT,
  RUNNER_TABLE,
  SQLSTATE,
  bootstrapAndMigrate,
  inRollback,
  migrationFiles,
  seedFixture,
  tryStatement,
  type Db,
  type Fixture,
} from "./helpers";

/** RESTRICT is reported as restrict_violation (23001) by newer servers and foreign_key_violation (23503) by older ones. */
const REFUSED_BY_REFERENCE: (string | undefined)[] = [SQLSTATE.foreignKeyViolation, SQLSTATE.restrictViolation];

export const DIFF_DOC = join(ROOT, "docs", "parity", "schema-target-diff.md");

const asArray = (v: string[] | string | null): string[] =>
  Array.isArray(v) ? v : v ? String(v).replace(/^\{|\}$/g, "").split(",") : [];

export function defineSchemaSuite(engine: string, open: () => Promise<Db>): void {
  describe(`target schema on ${engine}`, () => {
    let db: Db;

    beforeAll(async () => {
      db = await open();
      await bootstrapAndMigrate(db);
    }, 120_000);

    afterAll(async () => {
      await db?.close();
    });

    /** Fixture inside a rolled-back transaction. */
    const withFixture = (fn: (f: Fixture) => Promise<void>) =>
      inRollback(db, async () => {
        await fn(await seedFixture(db));
      });

    const voteSql = `INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at)
                     VALUES ($1, $2, $3, $4, $5, $6)`;
    const castOnline = (e: number, c: number, token: string) =>
      db.query(voteSql, [e, c, token, "ONLINE", null, JAKARTA_MIDNIGHT]);
    const markVoted = (e: number, v: number, method: "ONLINE" | "TPS", tps: number | null) =>
      db.query(
        `UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = $3, tps_id = $4
         WHERE election_id = $1 AND voter_id = $2`,
        [e, v, method, tps],
      );
    /** A check-in row that satisfies the state-machine checks for its status. */
    const checkin = (e: number, t: number, v: number, status: string) =>
      tryStatement(
        db,
        `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at,
                                   approved_at, cancelled_by, used_at, ended_at)
         VALUES ($1, $2, $3, $4::text::public.tps_checkin_status, 'VOTER_SCAN', now() + interval '10 minutes',
                 CASE WHEN $4::text IN ('APPROVED', 'USED') THEN now() END,
                 CASE WHEN $4::text = 'CANCELLED' THEN 'VOTER' END,
                 CASE WHEN $4::text = 'USED' THEN now() END,
                 CASE WHEN $4::text NOT IN ('PENDING', 'APPROVED') THEN now() END)`,
        [e, t, v, status],
      );

    // -----------------------------------------------------------------------------------------
    describe("applies from empty", () => {
      it("records every migration in the runner's table and leaves no myschema", async () => {
        const applied = await db.query<{ filename: string }>(`SELECT filename FROM ${RUNNER_TABLE} ORDER BY 1`);
        expect(applied.map((r) => r.filename)).toEqual(migrationFiles());
        expect(await db.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'myschema'`)).toHaveLength(0);
        const types = await db.query<{ n: string }>(
          `SELECT t.typname AS n FROM pg_type t JOIN pg_namespace s ON s.oid = t.typnamespace
           WHERE s.nspname = 'public' AND t.typtype = 'e' ORDER BY 1`,
        );
        expect(types.map((t) => t.n)).toEqual([
          "academic_status",
          "candidate_status",
          "election_status",
          "election_voter_status",
          "tps_checkin_status",
          "tps_status",
          "user_role",
          "vote_channel",
          "voting_method",
        ]);
        const states = await db.query<{ v: string }>(`SELECT unnest(enum_range(NULL::public.tps_checkin_status))::text AS v`);
        expect(states.map((s) => s.v)).toEqual(["PENDING", "APPROVED", "REJECTED", "USED", "EXPIRED", "CANCELLED"]);
        // VOTED and BLOCKED are derived from voter_status.has_voted and voter_status.is_eligible (C14).
        const ev = await db.query<{ v: string }>(`SELECT unnest(enum_range(NULL::public.election_voter_status))::text AS v`);
        expect(ev.map((s) => s.v)).toEqual(["PENDING", "VERIFIED", "REJECTED"]);
      });

      it("has the tables of C1-C18 and none of the dropped ones", async () => {
        const t = await tables(db);
        for (const required of [
          "account_tokens",
          "admin_audit_log",
          "auth_throttle",
          "published_groups",
          "votes",
          "voter_status",
          "election_voters",
          "tps_checkins",
          "tps_qr",
          "voter_tps_qr",
          "user_accounts",
          "user_sessions",
          RUNNER_TABLE,
        ]) {
          expect(t).toContain(required);
        }
        for (const dropped of [
          "vote_stats",
          "vote_tokens",
          "tps_ballot_scans",
          "candidate_qr_codes",
          "migration_history",
          "schema_migrations",
          "registration_tokens",
        ]) {
          expect(t).not.toContain(dropped);
        }
      });

      it("keeps online_max_sessions_per_voter, drops tps_require_ballot_qr, adds sealed_at", async () => {
        const cols = (await columns(db)).filter((c) => c.table === "elections").map((c) => c.column);
        expect(cols).toContain("online_max_sessions_per_voter");
        expect(cols).toContain("sealed_at");
        expect(cols).toContain("admin_closed_at");
        expect(cols).not.toContain("tps_require_ballot_qr");
      });

      it("has the voter_status, account, throttle and audit columns of C7, C8, C11-C13", async () => {
        const cols = await columns(db);
        const of = (t: string) => cols.filter((c) => c.table === t);
        const vs = of("voter_status").map((c) => c.column);
        expect(vs).toContain("digital_signature_path");
        expect(vs).toContain("cast_idempotency_key_hash");
        expect(vs).not.toContain("digital_signature_url");
        expect(vs).not.toContain("vote_token_hash");
        const ua = of("user_accounts");
        expect(ua.find((c) => c.column === "password_hash")?.nullable).toBe(true);
        expect(ua.find((c) => c.column === "email")?.nullable).toBe(true);
        expect(ua.map((c) => c.column)).toContain("activated_at");
        expect(of("account_tokens").map((c) => c.column)).toEqual([
          "id",
          "account_id",
          "purpose",
          "code_digest",
          "batch_id",
          "issued_by_account_id",
          "created_at",
          "expires_at",
          "used_at",
          "revoked_at",
        ]);
        expect(of("auth_throttle").map((c) => c.column)).toEqual(["bucket", "key", "window_start", "count", "updated_at"]);
        expect(of("admin_audit_log").map((c) => c.column)).toEqual([
          "id",
          "actor_account_id",
          "action",
          "entity_type",
          "entity_id",
          "metadata",
          "request_id",
          "created_at",
        ]);
      });

      it("has the check-in and QR columns of docs/tps-flow.md sections 2 to 4", async () => {
        const cols = await columns(db);
        const of = (t: string) => cols.filter((c) => c.table === t).map((c) => c.column);
        expect(of("tps_checkins")).toEqual(
          expect.arrayContaining(["source", "expires_at", "approved_at", "approved_by_id", "rejected_by_id", "rejection_reason", "cancelled_by", "used_at", "ended_at"]),
        );
        expect(cols.find((c) => c.table === "tps_checkins" && c.column === "expires_at")?.nullable).toBe(false);
        expect(of("tps_checkins")).not.toContain("voted_at");
        expect(of("tps_qr")).toEqual(["id", "tps_id", "secret", "is_active", "created_at", "rotated_at"]);
        expect(of("voter_tps_qr")).toEqual(["id", "voter_id", "election_id", "secret", "rotated_at", "created_at"]);
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("votes (C3)", () => {
      it("has exactly the seven columns, a uuid id and no default on cast_at", async () => {
        const v = (await columns(db)).filter((c) => c.table === "votes");
        expect(v.map((c) => c.column)).toEqual(["id", "election_id", "candidate_id", "token_hash", "channel", "tps_id", "cast_at"]);
        expect(v.find((c) => c.column === "id")!.type).toBe("uuid");
        expect(v.find((c) => c.column === "id")!.default).toBe("gen_random_uuid()");
        const castAt = v.find((c) => c.column === "cast_at")!;
        expect(castAt.default).toBeNull();
        expect(castAt.nullable).toBe(false);
        expect(castAt.type).toBe("timestamp with time zone");
      });

      it("has the epoch-arithmetic constraint on cast_at", async () => {
        const rows = await db.query<{ def: string }>(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_votes_cast_at_jakarta_midnight'`,
        );
        expect(rows).toHaveLength(1);
        expect(rows[0]!.def).toMatch(/EXTRACT\(epoch FROM cast_at\) \+ \(?25200/i);
        expect(rows[0]!.def).toMatch(/% \(?86400/);
      });

      for (const tz of ["UTC", "Asia/Jakarta"]) {
        it(`accepts only a UTC+7 midnight with TimeZone = ${tz}`, async () => {
          await withFixture(async (f) => {
            await db.exec(`SET LOCAL TIME ZONE '${tz}'`);
            const show = await db.query(`SELECT current_setting('TimeZone') AS tz`);
            expect(show[0]!.tz).toBe(tz);
            const attempt = (token: string, castAt: string) => tryStatement(db, voteSql, [f.e1, f.c1, token, "ONLINE", null, castAt]);

            // UTC+7 midnights, written three ways.
            expect(await attempt("ok-1", JAKARTA_MIDNIGHT)).toBeNull();
            expect(await attempt("ok-2", "2026-12-21 00:00:00+07")).toBeNull();
            expect(await attempt("ok-3", "2027-01-01T17:00:00.000Z")).toBeNull();

            // A UTC midnight and other instants are refused.
            for (const [i, bad] of [
              "2026-12-21T00:00:00Z",
              "2026-12-20T17:00:01Z",
              "2026-12-20T16:59:59.999Z",
              "2026-12-21T05:00:00Z",
              "2026-12-20T17:00:00.000001Z",
            ].entries()) {
              const err = await attempt(`bad-${i}`, bad);
              expect(err?.code, bad).toBe(SQLSTATE.checkViolation);
              expect(err?.constraint, bad).toBe("chk_votes_cast_at_jakarta_midnight");
            }

            // A literal without zone is read in the session zone: its midnight is accepted only in Jakarta.
            const local = await attempt("local", "2026-12-21 00:00:00");
            if (tz === "Asia/Jakarta") expect(local).toBeNull();
            else expect(local?.code).toBe(SQLSTATE.checkViolation);

            // An insert without cast_at is refused (no default).
            const noCast = await tryStatement(
              db,
              `INSERT INTO votes (election_id, candidate_id, token_hash, channel) VALUES ($1, $2, 'nocast', 'ONLINE')`,
              [f.e1, f.c1],
            );
            expect(noCast?.code).toBe(SQLSTATE.notNullViolation);
          });
        });
      }

      it("refuses a TPS ballot without a station and an online ballot with one", async () => {
        await withFixture(async (f) => {
          expect((await tryStatement(db, voteSql, [f.e1, f.c1, "a", "TPS", null, JAKARTA_MIDNIGHT]))?.constraint).toBe("chk_votes_channel_tps");
          expect((await tryStatement(db, voteSql, [f.e1, f.c1, "b", "ONLINE", f.t1, JAKARTA_MIDNIGHT]))?.constraint).toBe("chk_votes_channel_tps");
          expect(await tryStatement(db, voteSql, [f.e1, f.c1, "c", "TPS", f.t1, JAKARTA_MIDNIGHT])).toBeNull();
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("cross-election references (C16)", () => {
      it("refuses a vote naming another election's station", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(db, voteSql, [f.e1, f.c1, "x", "TPS", f.t2, JAKARTA_MIDNIGHT]);
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("votes_tps_fkey");
        });
      });

      it("refuses a vote for another election's candidate", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(db, voteSql, [f.e1, f.c2, "x", "ONLINE", null, JAKARTA_MIDNIGHT]);
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("votes_candidate_fkey");
        });
      });

      it("refuses a voter-status row naming another election's station", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(
            db,
            `UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'TPS', tps_id = $3
             WHERE election_id = $1 AND voter_id = $2`,
            [f.e1, f.v1, f.t2],
          );
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("voter_status_tps_fkey");
          await markVoted(f.e1, f.v1, "TPS", f.t1); // own station is fine
        });
      });

      it("refuses a check-in naming another election's station", async () => {
        await withFixture(async (f) => {
          const err = await checkin(f.e1, f.t2, f.v1, "PENDING");
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("tps_checkins_tps_fkey");
          expect(await checkin(f.e1, f.t1, f.v1, "PENDING")).toBeNull();
        });
      });

      it("refuses a preferred station or a published leaf of another election", async () => {
        await withFixture(async (f) => {
          const ev = await tryStatement(db, `UPDATE election_voters SET tps_id = $3 WHERE election_id = $1 AND voter_id = $2`, [f.e1, f.v1, f.t2]);
          expect(ev?.constraint).toBe("election_voters_tps_fkey");
          const pg = await tryStatement(
            db,
            `INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, 'TPS', $2, 'RESIDUAL')`,
            [f.e1, f.t2],
          );
          expect(pg?.constraint).toBe("published_groups_tps_fkey");
        });
      });

      it("refuses a voter QR for a voter not on that election's roll", async () => {
        await withFixture(async (f) => {
          const ins = (e: number, v: number) =>
            tryStatement(db, `INSERT INTO voter_tps_qr (election_id, voter_id, secret) VALUES ($1, $2, $3)`, [e, v, "s".repeat(43)]);
          expect((await ins(f.e2, f.v1))?.constraint).toBe("voter_tps_qr_election_voter_fkey");
          expect(await ins(f.e1, f.v1)).toBeNull();
          expect((await ins(f.e1, f.v1))?.constraint).toBe("ux_voter_tps_qr_election_voter");
        });
      });

      it("makes every station reference composite with election_id", async () => {
        const fks = await foreignKeys(db);
        for (const [table, name] of [
          ["votes", "votes_tps_fkey"],
          ["voter_status", "voter_status_tps_fkey"],
          ["tps_checkins", "tps_checkins_tps_fkey"],
          ["election_voters", "election_voters_tps_fkey"],
          ["published_groups", "published_groups_tps_fkey"],
        ]) {
          const fk = fks.find((k) => k.name === name);
          expect(fk, name).toBeDefined();
          expect(fk!.table).toBe(table);
          expect(fk!.columns).toEqual(["election_id", "tps_id"]);
          expect(fk!.refTable).toBe("tps");
          expect(fk!.refColumns).toEqual(["election_id", "id"]);
        }
        const single = fks.filter((k) => k.refTable === "tps" && k.columns.length === 1).map((k) => `${k.table}.${k.columns[0]}`);
        // Only an operator's account and a station QR refer to a station by id alone.
        expect(single.sort()).toEqual(["tps_qr.tps_id", "user_accounts.tps_id"]);
        const vc = fks.find((k) => k.name === "votes_candidate_fkey")!;
        expect(vc.columns).toEqual(["election_id", "candidate_id"]);
        expect(vc.refColumns).toEqual(["election_id", "id"]);
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("published_groups (C18)", () => {
      it("holds one row per (election, leaf), keyed by the leaf", async () => {
        await withFixture(async (f) => {
          const ins = (e: number, channel: string, tps: number | null, group: string) =>
            tryStatement(db, `INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, $2, $3, $4)`, [e, channel, tps, group]);
          expect(await ins(f.e1, "ONLINE", null, "ONLINE")).toBeNull();
          expect(await ins(f.e1, "TPS", f.t1, "RESIDUAL")).toBeNull();
          const dupOnline = await ins(f.e1, "ONLINE", null, "RESIDUAL");
          expect(dupOnline?.code).toBe(SQLSTATE.uniqueViolation);
          expect(dupOnline?.constraint).toBe("published_groups_pkey");
          expect((await ins(f.e1, "TPS", f.t1, `TPS:${f.t1}`))?.constraint).toBe("published_groups_pkey");
          const keys = await db.query<{ leaf_key: string }>(`SELECT leaf_key FROM published_groups WHERE election_id = $1 ORDER BY 1`, [f.e1]);
          expect(keys.map((k) => k.leaf_key)).toEqual(["ONLINE", `TPS:${f.t1}`]);
          // The same leaf in another election is a different row.
          expect(await ins(f.e2, "ONLINE", null, "ONLINE")).toBeNull();
        });
      });

      it("allows as group only RESIDUAL or the leaf's own key", async () => {
        await withFixture(async (f) => {
          const ins = (e: number, channel: string, tps: number | null, group: string) =>
            tryStatement(db, `INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, $2, $3, $4)`, [e, channel, tps, group]);
          expect((await ins(f.e1, "ONLINE", null, `TPS:${f.t1}`))?.constraint).toBe("chk_published_groups_group_key");
          expect((await ins(f.e1, "TPS", f.t1, "ONLINE"))?.constraint).toBe("chk_published_groups_group_key");
          expect((await ins(f.e1, "TPS", f.t1, `TPS:${f.t1 + 1000}`))?.constraint).toBe("chk_published_groups_group_key");
          expect((await ins(f.e1, "TPS", f.t1, "group one"))?.constraint).toBe("chk_published_groups_group_key");
          expect(await ins(f.e1, "TPS", f.t1, `TPS:${f.t1}`)).toBeNull();
          // A leaf is ONLINE without a station or TPS with one.
          expect((await ins(f.e2, "ONLINE", f.t2, "RESIDUAL"))?.constraint).toBe("chk_published_groups_leaf");
          expect((await ins(f.e2, "TPS", null, "RESIDUAL"))?.constraint).toBe("chk_published_groups_leaf");
          // leaf_key is derived, never written.
          const written = await tryStatement(
            db,
            `INSERT INTO published_groups (election_id, channel, tps_id, leaf_key, group_key) VALUES ($1, 'ONLINE', NULL, 'ONLINE', 'ONLINE')`,
            [f.e2],
          );
          expect(written?.code).toBe("428C9");
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("sealing (C17, admin close)", () => {
      const sealFixture = async (f: Fixture) => {
        await castOnline(f.e1, f.c1, "before-seal");
        await markVoted(f.e1, f.v1, "ONLINE", null);
        // The seal of step 23, in order: close, reshuffle the votes, write the groups, set sealed_at last.
        await db.query(`UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = $1`, [f.e1]);
        await db.query(`DELETE FROM votes WHERE election_id = $1`, [f.e1]);
        await db.query(voteSql, [f.e1, f.c1, "sl_after", "ONLINE", null, JAKARTA_MIDNIGHT]);
        await db.query(`INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, 'ONLINE', NULL, 'RESIDUAL')`, [f.e1]);
        await db.query(`UPDATE elections SET sealed_at = now() WHERE id = $1`, [f.e1]);
      };

      it("has admin_closed_at, written only on purpose, and a lazy status update leaves it alone", async () => {
        await withFixture(async (f) => {
          await db.query(`UPDATE elections SET status = 'VOTING_CLOSED' WHERE id = $1`, [f.e1]);
          const r = await db.query(`SELECT admin_closed_at FROM elections WHERE id = $1`, [f.e1]);
          expect(r[0]!.admin_closed_at).toBeNull();
          const col = (await columns(db)).find((c) => c.table === "elections" && c.column === "admin_closed_at")!;
          expect(col.type).toBe("timestamp with time zone");
          expect(col.nullable).toBe(true);
          expect(col.default).toBeNull();
        });
      });

      it("refuses sealed_at on an election that is not in a closed state, and reopening a sealed one", async () => {
        await withFixture(async (f) => {
          for (const st of ["DRAFT", "VOTING_OPEN", "QUIET_PERIOD"]) {
            const err = await tryStatement(db, `UPDATE elections SET status = $2, sealed_at = now() WHERE id = $1`, [f.e1, st]);
            expect(err?.constraint, st).toBe("chk_elections_sealed_status");
          }
          for (const st of ["VOTING_CLOSED", "CLOSED", "RECAP", "ARCHIVED"]) {
            await db.exec("SAVEPOINT closed_state");
            expect(await tryStatement(db, `UPDATE elections SET status = $2, sealed_at = now() WHERE id = $1`, [f.e2, st]), st).toBeNull();
            await db.exec("ROLLBACK TO SAVEPOINT closed_state");
          }
        });
        await withFixture(async (f) => {
          await sealFixture(f);
          const reopen = await tryStatement(db, `UPDATE elections SET status = 'VOTING_OPEN', admin_closed_at = NULL WHERE id = $1`, [f.e1]);
          expect(reopen?.constraint).toBe("chk_elections_sealed_status");
          // Moving between closed states after the seal is fine.
          expect(await tryStatement(db, `UPDATE elections SET status = 'RECAP' WHERE id = $1`, [f.e1])).toBeNull();
        });
      });

      it("lets the seal transaction reshuffle votes, then refuses any vote change once sealed_at is set", async () => {
        await withFixture(async (f) => {
          await sealFixture(f);
          const rows = await db.query<{ token_hash: string }>(`SELECT token_hash FROM votes WHERE election_id = $1`, [f.e1]);
          expect(rows.map((r) => r.token_hash)).toEqual(["sl_after"]);
          const sealed = (e: DbError | null) => e?.code === "P0001" && /sealed election/.test(e.message);
          expect(sealed(await tryStatement(db, voteSql, [f.e1, f.c1, "late", "ONLINE", null, JAKARTA_MIDNIGHT]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE votes SET token_hash = 'x' WHERE election_id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `DELETE FROM votes WHERE election_id = $1`, [f.e1]))).toBe(true);
          // A vote cannot be moved out of, or into, a sealed election either.
          expect(sealed(await tryStatement(db, `UPDATE votes SET election_id = $2, candidate_id = $3 WHERE election_id = $1`, [f.e1, f.e2, f.c2]))).toBe(true);
          await castOnline(f.e2, f.c2, "other-election");
          expect(sealed(await tryStatement(db, `UPDATE votes SET election_id = $1, candidate_id = $2 WHERE election_id = $3`, [f.e1, f.c1, f.e2]))).toBe(true);
          // Other elections are unaffected.
          expect(await tryStatement(db, voteSql, [f.e2, f.c2, "fine", "ONLINE", null, JAKARTA_MIDNIGHT])).toBeNull();
        });
      });

      it("refuses any change to published_groups of a sealed election, but not during the seal or an election delete", async () => {
        await withFixture(async (f) => {
          // During the seal (before sealed_at), rows may be written, rewritten and removed.
          await db.query(`UPDATE elections SET status = 'VOTING_CLOSED' WHERE id = $1`, [f.e1]);
          await db.query(`INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, 'TPS', $2, 'RESIDUAL')`, [f.e1, f.t1]);
          expect(await tryStatement(db, `UPDATE published_groups SET group_key = $2 WHERE election_id = $1`, [f.e1, `TPS:${f.t1}`])).toBeNull();
          expect(await tryStatement(db, `DELETE FROM published_groups WHERE election_id = $1`, [f.e1])).toBeNull();
          await db.query(`INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, 'ONLINE', NULL, 'RESIDUAL')`, [f.e1]);
          await db.query(`UPDATE elections SET sealed_at = now() WHERE id = $1`, [f.e1]);
          const sealed = (e: DbError | null) => e?.code === "P0001" && /published groups of sealed election/.test(e.message);
          expect(sealed(await tryStatement(db, `INSERT INTO published_groups (election_id, channel, tps_id, group_key) VALUES ($1, 'TPS', $2, 'RESIDUAL')`, [f.e1, f.t1]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE published_groups SET group_key = 'ONLINE' WHERE election_id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `DELETE FROM published_groups WHERE election_id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE published_groups SET election_id = $2 WHERE election_id = $1`, [f.e1, f.e2]))).toBe(true);
          // Step 23's alert test: disable the trigger inside a transaction that is rolled back.
          await db.exec("SAVEPOINT alert_test");
          await db.exec(`ALTER TABLE published_groups DISABLE TRIGGER published_groups_refuse_after_seal`);
          expect(await tryStatement(db, `DELETE FROM published_groups WHERE election_id = $1`, [f.e1])).toBeNull();
          await db.exec("ROLLBACK TO SAVEPOINT alert_test");
          expect(await db.query(`SELECT 1 FROM published_groups WHERE election_id = $1`, [f.e1])).toHaveLength(1);
          // e1 holds no vote, so deleting the sealed election is allowed and cascades through the trigger.
          expect(await tryStatement(db, `DELETE FROM elections WHERE id = $1`, [f.e1])).toBeNull();
          expect(await tryStatement(db, `SET CONSTRAINTS ALL IMMEDIATE`)).toBeNull();
          expect(await db.query(`SELECT 1 FROM published_groups WHERE election_id = $1`, [f.e1])).toHaveLength(0);
        });
      });

      it("refuses an admin close time on an open election; extending clears it", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(db, `UPDATE elections SET status = 'VOTING_OPEN', admin_closed_at = now() WHERE id = $1`, [f.e1]);
          expect(err?.constraint).toBe("chk_elections_admin_closed_not_open");
          await db.query(`UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = $1`, [f.e1]);
          // Reopening without clearing the admin close is refused; clearing it in the same update works.
          expect((await tryStatement(db, `UPDATE elections SET status = 'VOTING_OPEN' WHERE id = $1`, [f.e1]))?.constraint).toBe(
            "chk_elections_admin_closed_not_open",
          );
          expect(
            await tryStatement(db, `UPDATE elections SET status = 'VOTING_OPEN', admin_closed_at = NULL, voting_end_at = now() + interval '1 hour' WHERE id = $1`, [f.e1]),
          ).toBeNull();
        });
      });

      it("refuses changing or clearing sealed_at and moving the voting window of a sealed election", async () => {
        await withFixture(async (f) => {
          await sealFixture(f);
          const sealed = (e: DbError | null) => e?.code === "P0001" && /is sealed/.test(e.message);
          expect(sealed(await tryStatement(db, `UPDATE elections SET sealed_at = NULL WHERE id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE elections SET sealed_at = sealed_at + interval '1 second' WHERE id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE elections SET voting_end_at = now() + interval '1 hour' WHERE id = $1`, [f.e1]))).toBe(true);
          expect(sealed(await tryStatement(db, `UPDATE elections SET voting_start_at = now() WHERE id = $1`, [f.e1]))).toBe(true);
          // Before the seal, the end time can still be extended.
          expect(await tryStatement(db, `UPDATE elections SET voting_end_at = now() + interval '1 hour' WHERE id = $1`, [f.e2])).toBeNull();
          // Other fields of a sealed election may still change.
          expect(await tryStatement(db, `UPDATE elections SET description = 'hasil' WHERE id = $1`, [f.e1])).toBeNull();
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("secrecy structure (C3-C6, catalog)", () => {
      it("has no table holding both a voter-identifying and a candidate-identifying column", async () => {
        const ids = await identifyingColumns(db);
        expect(tablesWithBoth(ids)).toEqual([]);
        // Sanity: the rule sees both sides.
        expect(ids.candidate.has("votes")).toBe(true);
        expect(ids.candidate.has("candidate_media")).toBe(true);
        for (const t of [
          "auth_throttle",
          "voters",
          "voter_status",
          "election_voters",
          "tps_checkins",
          "voter_tps_qr",
          "user_accounts",
          "user_sessions",
          "account_tokens",
          "admin_audit_log",
        ]) {
          expect(ids.voter.has(t), t).toBe(true);
        }
      });

      it("the catalog rule detects a planted voter-candidate table, directly or through a reference", async () => {
        await inRollback(db, async () => {
          await db.exec(`CREATE TABLE public.planted_a (election_id bigint, voter_id bigint, candidate_id bigint)`);
          await db.exec(`CREATE TABLE public.planted_b (x bigint REFERENCES public.voter_status (id), y uuid REFERENCES public.candidate_media (id))`);
          await db.exec(`CREATE TABLE public.planted_c (s bigint REFERENCES public.user_sessions (id), v uuid REFERENCES public.votes (id))`);
          expect(tablesWithBoth(await identifyingColumns(db))).toEqual(["planted_a", "planted_b", "planted_c"]);
        });
      });

      it("has no bytea column", async () => {
        expect((await columns(db)).filter((c) => c.type === "bytea")).toEqual([]);
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("identity and accounts (C2, C11)", () => {
      it("voters.nim is unique", async () => {
        await inRollback(db, async () => {
          await db.query(`INSERT INTO voters (nim, name) VALUES ('2101001', 'A')`);
          const err = await tryStatement(db, `INSERT INTO voters (nim, name) VALUES ('2101001', 'B')`);
          expect(err?.code).toBe(SQLSTATE.uniqueViolation);
          expect(err?.constraint).toBe("voters_nim_key");
        });
      });

      it("accepts two accounts with no email and refuses two with the same email, ignoring case", async () => {
        await inRollback(db, async () => {
          const ins = (u: string, email: string | null) =>
            tryStatement(db, `INSERT INTO user_accounts (username, email, full_name) VALUES ($1, $2, 'X')`, [u, email]);
          expect(await ins("u1", null)).toBeNull();
          expect(await ins("u2", null)).toBeNull();
          expect(await ins("u3", "a@example.test")).toBeNull();
          const dup = await ins("u4", "a@example.test");
          expect(dup?.code).toBe(SQLSTATE.uniqueViolation);
          expect(dup?.constraint).toBe("ux_user_accounts_email");
          expect((await ins("u5", "A@Example.TEST"))?.constraint).toBe("ux_user_accounts_email");
          // An imported account has no password until activated.
          const rows = await db.query(`SELECT password_hash, activated_at FROM user_accounts WHERE username = 'u1'`);
          expect(rows[0]).toEqual({ password_hash: null, activated_at: null });
        });
      });

      it("account_tokens stores only a key-id-prefixed digest, for one of two purposes", async () => {
        await inRollback(db, async () => {
          const acc = await db.query<{ id: number }>(`INSERT INTO user_accounts (username, full_name) VALUES ('tok', 'T') RETURNING id`);
          const ins = (purpose: string, digest: string) =>
            tryStatement(
              db,
              `INSERT INTO account_tokens (account_id, purpose, code_digest, expires_at) VALUES ($1, $2, $3, now() + interval '7 days')`,
              [acc[0]!.id, purpose, digest],
            );
          const hex = "a".repeat(64);
          expect(await ins("ACTIVATE", `k1:${hex}`)).toBeNull();
          expect((await ins("RESET", `k1:${hex}`))?.code).toBe(SQLSTATE.uniqueViolation);
          expect((await ins("LOGIN", `k1:${"b".repeat(64)}`))?.constraint).toBe("account_tokens_purpose_check");
          expect((await ins("RESET", "ABCD-EFGH-JKLM"))?.constraint).toBe("account_tokens_code_digest_format");
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("row-level security and functions (C1, C9)", () => {
      it("enables row-level security on every table in public, including the runner's, with no policies", async () => {
        const rows = await db.query<{ relname: string; relrowsecurity: boolean }>(
          `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')`,
        );
        expect(rows.length).toBeGreaterThan(20);
        expect(rows.filter((r) => !r.relrowsecurity).map((r) => r.relname)).toEqual([]);
        expect(rows.map((r) => r.relname)).toContain(RUNNER_TABLE);
        const policies = await db.query(
          `SELECT 1 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'`,
        );
        expect(policies).toHaveLength(0);
      });

      it("pins search_path on every trigger function (and every function) in public", async () => {
        const fns = await db.query<{ proname: string; trigger: boolean; config: string[] | string | null }>(
          `SELECT p.proname, p.prorettype = 'pg_catalog.trigger'::regtype AS trigger, p.proconfig AS config
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' ORDER BY 1`,
        );
        expect(fns.filter((f) => f.trigger).map((f) => f.proname)).toEqual([
          "elections_sealed_immutable",
          "published_groups_refuse_after_seal",
          "sync_lecturer_from_voter",
          "sync_staff_from_voter",
          "sync_student_from_voter",
          "update_updated_at_column",
          "votes_refuse_after_seal",
        ]);
        for (const f of fns) expect(asArray(f.config), f.proname).toContain("search_path=public");
        // Every trigger in public calls one of these functions.
        const trg = await db.query<{ fn: string }>(
          `SELECT DISTINCT p.proname AS fn FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
           JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
        );
        for (const t of trg) expect(fns.map((f) => f.proname)).toContain(t.fn);
      });

      it("trigger functions work with an unrelated session search_path", async () => {
        await inRollback(db, async () => {
          await db.exec(`SET LOCAL search_path = pg_catalog`);
          const s = await db.query<{ id: number }>(`INSERT INTO public.students (nim, name) VALUES ('S1', 'S') RETURNING id`);
          await db.query(`INSERT INTO public.voters (nim, name, student_id, voter_type) VALUES ('S1', 'S', $1, 'STUDENT')`, [s[0]!.id]);
          await db.query(`UPDATE public.voters SET faculty_code = 'FT', cohort_year = 2024 WHERE nim = 'S1'`);
          const row = await db.query(`SELECT faculty_code, cohort_year FROM public.students WHERE nim = 'S1'`);
          expect(row[0]).toEqual({ faculty_code: "FT", cohort_year: 2024 });
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("integrity constraints (C15)", () => {
      it("refuses a second voter_status row for (election, voter)", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(db, `INSERT INTO voter_status (election_id, voter_id) VALUES ($1, $2)`, [f.e1, f.v1]);
          expect(err?.code).toBe(SQLSTATE.uniqueViolation);
          expect(err?.constraint).toBe("ux_voter_status_election_voter");
        });
      });

      it("refuses a second election_voters row for (election, voter)", async () => {
        await withFixture(async (f) => {
          const err = await tryStatement(db, `INSERT INTO election_voters (election_id, voter_id, nim) VALUES ($1, $2, 'other')`, [f.e1, f.v1]);
          expect(err?.code).toBe(SQLSTATE.uniqueViolation);
          expect(err?.constraint).toBe("ux_election_voters_election_voter");
        });
      });

      it("refuses a voter_status row without its election_voters row (checked at commit)", async () => {
        await withFixture(async (f) => {
          // v1 is not enrolled in e2. The pairing key is deferred to commit; force the check here.
          await db.query(`INSERT INTO voter_status (election_id, voter_id) VALUES ($1, $2)`, [f.e2, f.v1]);
          const err = await tryStatement(db, `SET CONSTRAINTS ALL IMMEDIATE`);
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("voter_status_election_voter_fkey");
        });
        await withFixture(async (f) => {
          await db.query(`DELETE FROM election_voters WHERE election_id = $1 AND voter_id = $2`, [f.e1, f.v1]);
          const err = await tryStatement(db, `SET CONSTRAINTS ALL IMMEDIATE`);
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("voter_status_election_voter_fkey");
        });
      });

      it("refuses the unpaired row at a real commit too", async () => {
        const f = await seedFixtureCommitted();
        try {
          await db.exec("BEGIN");
          await db.query(`INSERT INTO voter_status (election_id, voter_id) VALUES ($1, $2)`, [f.e2, f.v1]);
          let err: { code?: string } | null = null;
          try {
            await db.exec("COMMIT");
          } catch (e) {
            err = e as { code?: string };
          }
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(await db.query(`SELECT 1 FROM voter_status WHERE election_id = $1 AND voter_id = $2`, [f.e2, f.v1])).toHaveLength(0);
        } finally {
          await cleanupCommitted(f);
        }
      });

      it("refuses has_voted without voted_at or without voting_method, and cast columns without has_voted", async () => {
        await withFixture(async (f) => {
          const upd = (set: string) => tryStatement(db, `UPDATE voter_status SET ${set} WHERE election_id = $1 AND voter_id = $2`, [f.e1, f.v1]);
          expect((await upd(`has_voted = true, voting_method = 'ONLINE'`))?.constraint).toBe("chk_voter_status_voted");
          expect((await upd(`has_voted = true, voted_at = now()`))?.constraint).toBe("chk_voter_status_voted");
          expect((await upd(`voted_at = now()`))?.constraint).toBe("chk_voter_status_not_voted");
          expect((await upd(`cast_idempotency_key_hash = 'h'`))?.constraint).toBe("chk_voter_status_not_voted");
          expect(await upd(`has_voted = true, voted_at = now(), voting_method = 'ONLINE', cast_idempotency_key_hash = 'h'`)).toBeNull();
        });
      });

      it("refuses a TPS vote on the voter side without a station, and an online one with a station", async () => {
        await withFixture(async (f) => {
          const tpsNoStation = await tryStatement(
            db,
            `UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'TPS' WHERE election_id = $1 AND voter_id = $2`,
            [f.e1, f.v1],
          );
          expect(tpsNoStation?.constraint).toBe("chk_voter_status_tps_vote");
          const onlineWithStation = await tryStatement(
            db,
            `UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'ONLINE', tps_id = $3 WHERE election_id = $1 AND voter_id = $2`,
            [f.e1, f.v1, f.t1],
          );
          expect(onlineWithStation?.constraint).toBe("chk_voter_status_tps_vote");
        });
      });

      it("refuses a signature URL in digital_signature_path", async () => {
        await withFixture(async (f) => {
          const set = (p: string) =>
            tryStatement(db, `UPDATE voter_status SET digital_signature_path = $3 WHERE election_id = $1 AND voter_id = $2`, [f.e1, f.v1, p]);
          expect((await set("https://x.supabase.co/storage/v1/object/public/pemira/signatures/1/2.png"))?.constraint).toBe(
            "chk_voter_status_signature_is_path",
          );
          expect(await set("signatures/1/2/abc.png")).toBeNull();
        });
      });

      it("allows one PENDING or APPROVED check-in per voter per election, and has CANCELLED", async () => {
        await withFixture(async (f) => {
          expect(await checkin(f.e1, f.t1, f.v1, "PENDING")).toBeNull();
          const second = await checkin(f.e1, f.t1, f.v1, "PENDING");
          expect(second?.code).toBe(SQLSTATE.uniqueViolation);
          expect(second?.constraint).toBe("ux_tps_checkins_one_open");
          expect((await checkin(f.e1, f.t1, f.v1, "APPROVED"))?.constraint).toBe("ux_tps_checkins_one_open");
          // Terminal check-ins do not count.
          for (const s of ["REJECTED", "EXPIRED", "CANCELLED", "USED"]) expect(await checkin(f.e1, f.t1, f.v1, s), s).toBeNull();
          // Another voter, or the same voter in another election, is independent.
          expect(await checkin(f.e1, f.t1, f.v2, "PENDING")).toBeNull();
          expect(await checkin(f.e2, f.t2, f.v2, "APPROVED")).toBeNull();
          // Once the open one is cancelled, a new one may be created.
          await db.query(
            `UPDATE tps_checkins SET status = 'CANCELLED', cancelled_by = 'VOTER', ended_at = now()
             WHERE election_id = $1 AND voter_id = $2 AND status = 'PENDING'`,
            [f.e1, f.v1],
          );
          expect(await checkin(f.e1, f.t1, f.v1, "APPROVED")).toBeNull();
          // The baseline's VOTED value is gone.
          expect((await checkin(f.e1, f.t1, f.v2, "VOTED"))?.code).toBe("22P02");
        });
      });

      it("keeps check-in rows consistent with the state machine of docs/tps-flow.md", async () => {
        await withFixture(async (f) => {
          const base = `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at, approved_at, cancelled_by, used_at, ended_at, rejection_reason)
                        VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes', $6, $7, $8, $9, $10)`;
          const ins = (status: string, source: string, approved: boolean, cancelledBy: string | null, used: boolean, ended: boolean, reason: string | null = null) =>
            tryStatement(db, base, [f.e1, f.t1, f.v1, status, source, approved ? "now" : null, cancelledBy, used ? "now" : null, ended ? "now" : null, reason]);
          expect((await ins("PENDING", "SOMEWHERE", false, null, false, false))?.constraint).toBe("chk_tps_checkins_source");
          expect((await ins("CANCELLED", "VOTER_SCAN", false, null, false, true))?.constraint).toBe("chk_tps_checkins_cancelled_by");
          expect((await ins("CANCELLED", "VOTER_SCAN", false, "NOBODY", false, true))?.constraint).toBe("chk_tps_checkins_cancelled_by");
          expect((await ins("PENDING", "VOTER_SCAN", false, "VOTER", false, false))?.constraint).toBe("chk_tps_checkins_cancelled_by");
          expect((await ins("USED", "OPERATOR_SCAN", true, null, false, true))?.constraint).toBe("chk_tps_checkins_used");
          expect((await ins("APPROVED", "OPERATOR_MANUAL", false, null, false, false))?.constraint).toBe("chk_tps_checkins_approved");
          expect((await ins("REJECTED", "VOTER_SCAN", false, null, false, false))?.constraint).toBe("chk_tps_checkins_ended");
          expect((await ins("PENDING", "VOTER_SCAN", false, null, false, true))?.constraint).toBe("chk_tps_checkins_ended");
          expect((await ins("REJECTED", "VOTER_SCAN", false, null, false, true, "x".repeat(141)))?.constraint).toBe(
            "chk_tps_checkins_rejection_reason",
          );
          const noExpiry = await tryStatement(db, `INSERT INTO tps_checkins (election_id, tps_id, voter_id, source) VALUES ($1, $2, $3, 'VOTER_SCAN')`, [
            f.e1,
            f.t1,
            f.v1,
          ]);
          expect(noExpiry?.code).toBe(SQLSTATE.notNullViolation);
          expect(await ins("REJECTED", "VOTER_SCAN", false, null, false, true, "foto tidak cocok")).toBeNull();
          expect(await ins("APPROVED", "OPERATOR_SCAN", true, null, false, false)).toBeNull();
        });
      });

      it("refuses a check-in through another station's QR, or for a voter not on the roll", async () => {
        await withFixture(async (f) => {
          const q2 = await db.query<{ id: number }>(`INSERT INTO tps_qr (tps_id, secret) VALUES ($1, $2) RETURNING id`, [f.t2, "Z".repeat(26)]);
          const q1 = await db.query<{ id: number }>(`INSERT INTO tps_qr (tps_id, secret) VALUES ($1, $2) RETURNING id`, [f.t1, "Y".repeat(26)]);
          const sql = `INSERT INTO tps_checkins (election_id, tps_id, voter_id, qr_id, source, expires_at)
                       VALUES ($1, $2, $3, $4, 'VOTER_SCAN', now() + interval '10 minutes')`;
          const wrongQr = await tryStatement(db, sql, [f.e1, f.t1, f.v1, q2[0]!.id]);
          expect(wrongQr?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(wrongQr?.constraint).toBe("tps_checkins_qr_fkey");
          expect(await tryStatement(db, sql, [f.e1, f.t1, f.v1, q1[0]!.id])).toBeNull();
          // v1 is not on e2's roll; the enrolment key is deferred like the voter_status pairing.
          expect(await tryStatement(db, sql, [f.e2, f.t2, f.v1, q2[0]!.id])).toBeNull();
          const err = await tryStatement(db, `SET CONSTRAINTS ALL IMMEDIATE`);
          expect(err?.code).toBe(SQLSTATE.foreignKeyViolation);
          expect(err?.constraint).toBe("tps_checkins_election_voter_fkey");
        });
      });

      it("keeps election_voters.nim equal to the voter's nim", async () => {
        await withFixture(async (f) => {
          const wrong = await tryStatement(db, `INSERT INTO voters (nim, name) VALUES ('NIMX', 'X')`);
          expect(wrong).toBeNull();
          const vx = await db.query<{ id: number }>(`SELECT id FROM voters WHERE nim = 'NIMX'`);
          const bad = await tryStatement(db, `INSERT INTO election_voters (election_id, voter_id, nim) VALUES ($1, $2, 'SOMEONE-ELSE')`, [f.e1, vx[0]!.id]);
          expect(bad?.constraint).toBe("election_voters_voter_nim_fkey");
          await db.query(`UPDATE voters SET nim = 'RENAMED' WHERE id = $1`, [f.v2]);
          const ev = await db.query<{ nim: string }>(`SELECT nim FROM election_voters WHERE voter_id = $1 ORDER BY election_id`, [f.v2]);
          expect(ev.map((r) => r.nim)).toEqual(["RENAMED", "RENAMED"]);
        });
      });

      it("allows one active station QR per station", async () => {
        await withFixture(async (f) => {
          const ins = (secret: string, active: boolean) =>
            tryStatement(db, `INSERT INTO tps_qr (tps_id, secret, is_active) VALUES ($1, $2, $3)`, [f.t1, secret, active]);
          expect(await ins("A".repeat(26), true)).toBeNull();
          expect((await ins("B".repeat(26), true))?.constraint).toBe("ux_tps_active_qr");
          expect(await ins("C".repeat(26), false)).toBeNull();
          expect(await ins("D".repeat(26), false)).toBeNull();
          expect((await ins("short", false))?.constraint).toBe("chk_tps_qr_secret_length");
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("delete actions (C16)", () => {
      it("declares RESTRICT on the five references of C16", async () => {
        const fks = await foreignKeys(db);
        for (const [table, col, name] of [
          ["votes", "candidate_id", "votes_candidate_fkey"],
          ["votes", "tps_id", "votes_tps_fkey"],
          ["voter_status", "voter_id", "voter_status_voter_id_fkey"],
          ["voter_status", "tps_id", "voter_status_tps_fkey"],
          ["election_voters", "voter_id", "election_voters_voter_id_fkey"],
        ] as const) {
          const fk = fks.find((k) => k.name === name);
          expect(fk?.table).toBe(table);
          expect(fk?.columns.at(-1)).toBe(col);
          expect(fk, `${table}.${col}`).toBeDefined();
          expect(fk!.onDelete, `${table}.${col}`).toBe("r");
        }
        // No reference out of votes may cascade or detach a vote.
        for (const fk of fks.filter((k) => k.table === "votes")) expect(fk.onDelete, fk.name).toBe("r");
      });

      it("refuses deleting a candidate that a vote refers to", async () => {
        await withFixture(async (f) => {
          await castOnline(f.e1, f.c1, "t1");
          const err = await tryStatement(db, `DELETE FROM candidates WHERE id = $1`, [f.c1]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          expect(err?.constraint).toBe("votes_candidate_fkey");
          expect(await db.query(`SELECT 1 FROM votes WHERE election_id = $1`, [f.e1])).toHaveLength(1);
        });
      });

      it("refuses deleting a station that a vote refers to", async () => {
        await withFixture(async (f) => {
          await db.query(voteSql, [f.e1, f.c1, "t1", "TPS", f.t1, JAKARTA_MIDNIGHT]);
          const err = await tryStatement(db, `DELETE FROM tps WHERE id = $1`, [f.t1]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          expect(err?.constraint).toBe("votes_tps_fkey");
        });
      });

      it("refuses deleting a station that a voter-status row refers to", async () => {
        await withFixture(async (f) => {
          await markVoted(f.e1, f.v1, "TPS", f.t1);
          const err = await tryStatement(db, `DELETE FROM tps WHERE id = $1`, [f.t1]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          expect(err?.constraint).toBe("voter_status_tps_fkey");
          const vs = await db.query<{ tps_id: string | number }>(`SELECT tps_id FROM voter_status WHERE election_id = $1 AND voter_id = $2`, [f.e1, f.v1]);
          expect(Number(vs[0]!.tps_id)).toBe(f.t1);
        });
      });

      it("refuses deleting a voter that a voter-status row refers to", async () => {
        await withFixture(async (f) => {
          // Remove the roll rows' own reference first, so only voter_status refers to the voter.
          await markVoted(f.e1, f.v1, "ONLINE", null);
          await db.exec(`ALTER TABLE election_voters DROP CONSTRAINT election_voters_voter_id_fkey`);
          await db.exec(`ALTER TABLE election_voters DROP CONSTRAINT election_voters_voter_nim_fkey`);
          const err = await tryStatement(db, `DELETE FROM voters WHERE id = $1`, [f.v1]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          expect(err?.constraint).toBe("voter_status_voter_id_fkey");
          expect(await db.query(`SELECT 1 FROM voter_status WHERE voter_id = $1`, [f.v1])).toHaveLength(1);
        });
      });

      it("refuses deleting a voter that only an election_voters row refers to", async () => {
        await withFixture(async (f) => {
          const v = await db.query<{ id: number }>(`INSERT INTO voters (nim, name) VALUES ('EVONLY', 'E') RETURNING id`);
          await db.query(`INSERT INTO election_voters (election_id, voter_id, nim) VALUES ($1, $2, 'EVONLY')`, [f.e1, v[0]!.id]);
          const err = await tryStatement(db, `DELETE FROM voters WHERE id = $1`, [v[0]!.id]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          expect(["election_voters_voter_id_fkey", "election_voters_voter_nim_fkey"]).toContain(err?.constraint);
        });
      });

      it("refuses deleting an election that holds votes, and deletes a draft election with its roll", async () => {
        await withFixture(async (f) => {
          await castOnline(f.e1, f.c1, "t1");
          const err = await tryStatement(db, `DELETE FROM elections WHERE id = $1`, [f.e1]);
          expect(REFUSED_BY_REFERENCE).toContain(err?.code);
          // e2 has a candidate, a station with a QR, a roll row, a voter-status row, a voter QR and a check-in, but no vote.
          const qr = await db.query<{ id: number }>(`INSERT INTO tps_qr (tps_id, secret) VALUES ($1, $2) RETURNING id`, [f.t2, "Q".repeat(26)]);
          await db.query(
            `INSERT INTO tps_checkins (election_id, tps_id, voter_id, qr_id, status, source, expires_at, ended_at)
             VALUES ($1, $2, $3, $4, 'EXPIRED', 'VOTER_SCAN', now(), now())`,
            [f.e2, f.t2, f.v2, qr[0]!.id],
          );
          await db.query(`INSERT INTO voter_tps_qr (election_id, voter_id, secret) VALUES ($1, $2, $3)`, [f.e2, f.v2, "s".repeat(43)]);
          expect(await tryStatement(db, `DELETE FROM elections WHERE id = $1`, [f.e2])).toBeNull();
          expect(await tryStatement(db, `SET CONSTRAINTS ALL IMMEDIATE`)).toBeNull();
          expect(await db.query(`SELECT 1 FROM voter_status WHERE election_id = $1`, [f.e2])).toHaveLength(0);
          expect(await db.query(`SELECT 1 FROM voters WHERE id = $1`, [f.v2])).toHaveLength(1);
        });
      });
    });

    // -----------------------------------------------------------------------------------------
    describe("voting method: one column per fact (C14)", () => {
      it("matches the list in the diff document", async () => {
        const doc = readFileSync(DIFF_DOC, "utf8");
        const block = doc.split("<!-- voting-method-columns:start -->")[1]?.split("<!-- voting-method-columns:end -->")[0];
        expect(block, "voting-method block in schema-target-diff.md").toBeDefined();
        const listed = [...block!.matchAll(/^\|[^|]+\|\s*`([a-z_]+)\.([a-z_]+)`\s*\|/gm)].map((m) => `${m[1]}.${m[2]}`);
        expect(listed.length).toBeGreaterThan(5);
        expect(new Set(listed).size).toBe(listed.length); // each column once
        const cols = await columns(db);
        const all = new Set(cols.map((c) => `${c.table}.${c.column}`));
        for (const l of listed) expect(all.has(l), l).toBe(true);
        // Every column typed as a method or a channel is one of the listed facts.
        const typed = cols.filter((c) => c.type === "voting_method" || c.type === "vote_channel").map((c) => `${c.table}.${c.column}`);
        for (const t of typed) expect(listed, t).toContain(t);
        for (const gone of [
          "voters.voting_method",
          "voters.voting_method_preference",
          "voter_status.preferred_method",
          "voter_status.online_allowed",
          "voter_status.tps_allowed",
          "elections.tps_require_ballot_qr",
        ]) {
          expect(all.has(gone), gone).toBe(false);
        }
      });
    });

    // Committed fixture for the one test that needs a real COMMIT.
    async function seedFixtureCommitted(): Promise<Fixture> {
      await db.exec("BEGIN");
      const f = await seedFixture(db);
      await db.exec("COMMIT");
      return f;
    }
    async function cleanupCommitted(f: Fixture): Promise<void> {
      await db.query(`DELETE FROM elections WHERE id = ANY($1::bigint[])`, [[f.e1, f.e2]]);
      await db.query(`DELETE FROM voters WHERE id = ANY($1::bigint[])`, [[f.v1, f.v2]]);
    }
  });
}
