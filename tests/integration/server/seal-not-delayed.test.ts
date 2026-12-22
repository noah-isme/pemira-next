/**
 * No voter can hold up the close or the seal by repeating a request (docs/tps-flow.md 9.1): both wait `FOR UPDATE` on
 * the election row for as long as other transactions' key-share locks on it keep overlapping, and nothing makes a new
 * one queue behind them. Every route a voter can call is repeated here, by one voter over eight connections, while the
 * election is locked again and again. `SEAL_TIMES_FILE` collects the measured times. Docker only: PGlite has one backend.
 */
process.env.DB_POOL_MAX = "24";
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import { appendFileSync } from "node:fs";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { CAST_LIMIT_PER_VOTER } from "@/config/voting";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api, cast, checkin, enrolMany, key, resetVotes, tally, total } from "../support/voting";

const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { castOnline } = await import("@/server/voting/cast");
const { castAtStation } = await import("@/server/voting/tps-cast");
const { castKeyHash } = await import("@/server/voting/http");
const { getReceipt } = await import("@/server/voting/receipt");
const { cancelByVoter, checkInByVoter } = await import("@/server/tps/checkin");
const { issueVoterQr, rotateVoterQr } = await import("@/server/voting/voter-qr");
const { updateVotingMethod } = await import("@/server/voter/profile");

const V = 1;
const ACCOUNT = 3;
const PARALLEL = 8;
const LIMIT_MS = 3000;
const NO_CANDIDATE = 987654321;

describe.skipIf(testDb().engine === "pglite")("one voter repeats a request while the election is to be closed or sealed (Docker)", () => {
  let closer: Client;
  let cookie = "";
  const end = new Date(Date.now() + 60_000);
  const inTime = new Date(end.getTime() - 30_000);
  const late = new Date(end.getTime() + 1000);
  const mine = (candidateId = 1) => ({ electionId: 1, voterId: V, candidateId, keyHash: castKeyHash(1, V, key()) });
  const actor = { accountId: ACCOUNT, requestId: "seal-test" };

  beforeAll(async () => {
    await loadTargetSeed();
    cookie = await sessionCookie(ACCOUNT);
    closer = await connect();
  });
  afterAll(() => closer?.end());
  beforeEach(async () => {
    await resetVotes();
    await query("DELETE FROM auth_throttle");
    await query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [end]);
  });

  /** How long `FOR UPDATE` on the election takes, in ms; the limit when it never comes. */
  async function lockTime(limitMs = LIMIT_MS): Promise<number> {
    const t = performance.now();
    await closer.query("BEGIN");
    try {
      await closer.query(`SET LOCAL statement_timeout = ${limitMs}`); // not lock_timeout: that starts anew with every lock it waits out
      await closer.query("SELECT 1 FROM elections WHERE id = 1 FOR UPDATE");
      return performance.now() - t;
    } catch {
      return limitMs;
    } finally {
      await closer.query("ROLLBACK");
    }
  }

  async function measure(name: string, repeat: (round: number) => Promise<unknown>): Promise<void> {
    let stop = false;
    let answered = 0;
    const loops = Array.from({ length: PARALLEL }, async () => {
      while (!stop) {
        await repeat(answered).catch(() => {});
        answered++;
        await new Promise((r) => setImmediate(r));
      }
    });
    const times: number[] = [];
    try {
      await new Promise((r) => setTimeout(r, 200));
      const started = performance.now();
      // At least eight times, and on a busy machine until the voter has come round again.
      for (let i = 0; i < 8 || (answered <= PARALLEL && performance.now() - started < 20_000); i++) {
        times.push(await lockTime());
        if (times.at(-1)! >= LIMIT_MS) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    } finally {
      stop = true;
      await Promise.all(loops);
    }
    const max = Math.max(...times);
    if (process.env.SEAL_TIMES_FILE) appendFileSync(process.env.SEAL_TIMES_FILE, `${name}: max ${max >= LIMIT_MS ? "NEVER" : `${max.toFixed(0)} ms`} of ${times.length}, ${answered} answered\n`);
    expect(answered).toBeGreaterThan(PARALLEL);
    expect(max).toBeLessThan(LIMIT_MS / 3);
  }

  const cancelled = async () => {
    const id = await checkin(V, "PENDING");
    await withClock(inTime, () => cancelByVoter(id, V, actor));
    return id;
  };

  for (const [when, at] of [["voting open", inTime], ["after the end", late]] as const) {
    const now = <T>(f: () => T): T => withClock(at, f);
    describe(when, () => {
      test("online cast, not voted, refused every time", () => measure(`${when}, online cast refused`, () => now(() => castOnline(mine(NO_CANDIDATE)))));
      test("online cast, voted", async () => {
        const first = mine();
        await withClock(inTime, () => castOnline(first));
        await measure(`${when}, online cast by a voter who voted, same key`, () => now(() => castOnline(first)));
        await measure(`${when}, online cast by a voter who voted, new key`, () => now(() => castOnline(mine())));
        expect(await tally()).toEqual({ 1: 1 });
      });
      test("station cast, not voted, no check-in", () => measure(`${when}, station cast refused`, () => now(() => castAtStation(mine()))));
      test("station cast, voted", async () => {
        await checkin(V, "APPROVED");
        const first = mine();
        await withClock(inTime, () => castAtStation(first));
        await measure(`${when}, station cast by a voter who voted, same key`, () => now(() => castAtStation(first)));
        await measure(`${when}, station cast by a voter who voted, new key`, () => now(() => castAtStation(mine())));
        expect(await tally()).toEqual({ 1: 1 });
      });
      test("online cast of a blacklisted voter", async () => {
        await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = $1", [V]);
        await measure(`${when}, online cast by a blacklisted voter`, () => now(() => castOnline(mine())));
      });
      test("cancelling a check-in that has ended", async () => {
        const id = await cancelled();
        await measure(`${when}, cancel of a cancelled check-in`, () => now(() => cancelByVoter(id, V, actor)));
      });
      test("cancelling another voter's check-in", async () => {
        const id = await checkin(2, "PENDING");
        await measure(`${when}, cancel of another voter's check-in`, () => now(() => cancelByVoter(id, V, actor)));
      });
      test("station QR scan, over HTTP with its throttle", () => measure(`${when}, scan (HTTP)`, () => now(() => api(cookie, "POST", "/tps/checkin/scan", { qr_payload: "PEMIRA|S1|1|AAAAAAAAAAAAAAAAAAAAAAAAAA" }))));
      test("receipt, voter QR, preference", async () => {
        await measure(`${when}, receipt`, () => now(() => getReceipt(1, V)));
        await measure(`${when}, voter QR`, () => now(() => issueVoterQr(V)));
        await measure(`${when}, voter QR rotation`, () => now(() => rotateVoterQr(V)));
        await measure(`${when}, voting preference`, (i) => now(() => updateVotingMethod(V, 1, i % 2 ? "ONLINE" : "TPS")));
      });
    });
  }

  test("casts refused without a pause from before the end until after it", async () => {
    let at = inTime;
    setTimeout(() => (at = late), 100);
    await measure("across the end, online cast refused", () => withClock(at, () => castOnline(mine(NO_CANDIDATE))));
  });

  /**
   * Many voters are another matter: their key-share locks may keep overlapping, which is what the runbook's way out is
   * for (docs/closing-voting.md). What is promised here is the ordinary rush, every voter sending one ballot, and that
   * voters whose casts are refused get no further than the allowance of the routes' throttle. The engine alone does not
   * bound the latter, which is only measured (`SEAL_TIMES_FILE`).
   */
  describe("many voters", () => {
    const SENDERS = 20;
    let voters: { voterId: number; accountId: number }[];
    beforeAll(async () => {
      voters = await enrolMany(1500);
    });
    const as = (voterId: number, candidateId: number) => ({ electionId: 1, voterId, candidateId, keyHash: castKeyHash(1, voterId, key()) });
    const record = (line: string) => process.env.SEAL_TIMES_FILE && appendFileSync(process.env.SEAL_TIMES_FILE, `${line}\n`);

    /** Measures eight times, and goes on until more than `beyond` casts were sent: how many eight take depends on the machine. */
    async function rush(name: string, limitMs: number, next: (sender: number) => (() => Promise<unknown>) | null, beyond = 0): Promise<{ max: number; sent: number }> {
      let stop = false;
      let sent = 0;
      const senders = Array.from({ length: SENDERS }, async (_, sender) => {
        for (let send = next(sender); send && !stop; send = next(sender)) {
          await withClock(inTime, send).catch(() => {});
          sent++;
        }
      });
      const times: number[] = [];
      const started = performance.now();
      try {
        await new Promise((r) => setTimeout(r, 100));
        for (let i = 0; i < 8 || (sent <= beyond && performance.now() - started < 40_000); i++) {
          times.push(await lockTime(limitMs));
          if (times.at(-1)! >= limitMs) break;
          await new Promise((r) => setTimeout(r, 50));
        }
      } finally {
        stop = true;
        await Promise.all(senders);
      }
      const max = Math.max(...times);
      const rate = (sent / ((performance.now() - started) / 1000)).toFixed(0);
      record(`${name}: max ${max >= limitMs ? `over ${limitMs} ms` : `${max.toFixed(0)} ms`}, all [${times.map((t) => t.toFixed(0)).join(", ")}], ${sent} casts, ${rate}/s`);
      return { max, sent };
    }

    test("each sends one ballot, twenty at a time", async () => {
      let i = 0;
      const { max, sent } = await rush("many voters, one ballot each", 10_000, () => (i < voters.length ? ((v) => () => castOnline(as(v.voterId, 1)))(voters[i++]) : null));
      expect(total(await tally())).toBe(sent);
      expect(max).toBeLessThan(10_000);
    });

    test("twenty whose casts are refused, over HTTP: the wait ends with the minute's allowance", async () => {
      const allowance = SENDERS * CAST_LIMIT_PER_VOTER;
      const cookies = await Promise.all(voters.slice(0, SENDERS).map((v) => sessionCookie(v.accountId)));
      const { max, sent } = await rush("many voters, refused casts over HTTP with the throttle", 10_000, (sender) => () => cast(cookies[sender], NO_CANDIDATE), allowance);
      expect(sent).toBeGreaterThan(allowance); // it did run into the limit
      expect(max).toBeLessThan(10_000);
    });

    /** The way out of docs/closing-voting.md, against senders nothing slows down: the end just past, then the seal. */
    test("closing starves: moving the end to just past and sealing works at once", async () => {
      await query("UPDATE elections SET voting_end_at = now() + interval '1 day' WHERE id = 1");
      const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
      let stop = false;
      const senders = Array.from({ length: SENDERS }, async (_, i) => {
        while (!stop) await castOnline(as(voters[i].voterId, NO_CANDIDATE)).catch(() => {});
      });
      try {
        await new Promise((r) => setTimeout(r, 200));
        expect(await lockTime(2000)).toBe(2000); // what "Tutup Voting" waits for does not come
        const t = performance.now();
        const minute = new Date(Math.floor(Date.now() / 60_000) * 60_000 - 60_000); // as the form sends it
        const moved = await api(admin, "PUT", "/admin/elections/1", { voting_end_at: minute.toISOString() });
        expect(moved.status).toBe(200);
        const sealed = await api(admin, "POST", "/admin/elections/1/actions/seal");
        const took = performance.now() - t;
        record(`way out, twenty voters without a pause: end moved and sealed in ${took.toFixed(0)} ms`);
        expect([sealed.status, sealed.body.data?.seal?.state]).toEqual([200, "SEALED"]);
        expect(took).toBeLessThan(3000);
      } finally {
        stop = true;
        await Promise.all(senders);
      }
      const again = await api(admin, "POST", "/admin/elections/1/actions/seal"); // repeating it is harmless
      expect(again.status).toBe(200);
      expect((await api(admin, "POST", "/admin/elections/1/actions/close-voting")).status).toBe(409); // ELECTION_SEALED
    });

    test("once the end has passed and a read has noted it, closing answers ELECTION_ALREADY_CLOSED and sealing still works", async () => {
      const admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
      await query("UPDATE elections SET voting_end_at = now() - interval '1 minute' WHERE id = 1");
      await api(null, "GET", "/elections");
      const close = await api(admin, "POST", "/admin/elections/1/actions/close-voting");
      expect([close.status, close.body.code]).toEqual([400, "ELECTION_ALREADY_CLOSED"]);
      expect((await api(admin, "POST", "/admin/elections/1/actions/seal")).status).toBe(200);
    });

    test.runIf(process.env.SEAL_TIMES_FILE)("measured only: twenty voters whose casts are refused, without a pause", () =>
      rush("many voters, refused casts without a pause", 10_000, (sender) => () => castOnline(as(voters[sender].voterId, NO_CANDIDATE))),
    );
  });

  test("the check-in itself, as fast as its throttle lets one voter", async () => {
    const qr = (await query<{ id: number }>("SELECT id FROM tps_qr WHERE tps_id = 1 AND is_active")).rows[0].id;
    let left = 10;
    await measure("voting open, 10 check-ins at once, the minute's allowance", async () => {
      if (left-- > 0) await withClock(inTime, () => checkInByVoter({ electionId: 1, tpsId: 1, qrId: qr, voterId: V }, actor));
      else await new Promise((r) => setTimeout(r, 5));
    });
  });
});
