/** The per-voter limit of both cast routes (docs/tps-flow.md 5.1): counted on `auth_throttle`, before the vote engine. */
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import pg from "pg";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { CAST_LIMIT_PER_VOTER } from "@/config/voting";
import { TARGET_SEED } from "../../contract/seed/target";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api, cast, checkin, key, resetVotes, tally } from "../support/voting";

const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { windowOf } = await import("@/server/auth/throttle");

let student: string, lecturer: string;
const T0 = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 20_000); // 20 s into a minute
const at = <T>(ms: number, run: () => Promise<T>) => withClock(new Date(T0.getTime() + ms), run);
const castTps = (cookie: string, k = key()) => api(cookie, "POST", "/voting/tps/cast", { candidate_id: 1 }, { "idempotency-key": k });
const counted = async (voterId: number) =>
  (await query<{ n: number }>("SELECT coalesce(sum(count), 0)::int AS n FROM auth_throttle WHERE bucket = 'cast.voter' AND key = $1", [String(voterId)])).rows[0].n;
const used = (voterId: number, n: number) =>
  query("INSERT INTO auth_throttle (bucket, key, window_start, count, updated_at) VALUES ('cast.voter', $1, $2, $3, $2)", [String(voterId), windowOf(T0, 60).start, n]);

beforeAll(async () => {
  await loadTargetSeed();
  [student, lecturer] = await Promise.all([TARGET_SEED.accounts.STUDENT, TARGET_SEED.accounts.LECTURER].map((a) => sessionCookie(a.id)));
});
beforeEach(async () => {
  await resetVotes();
  await query("DELETE FROM auth_throttle");
});

describe(`the limit of a voter's casts on ${testDb().engine}`, () => {
  test("both routes count together; over the limit 429 with the time to wait; the next minute the vote is recorded", async () => {
    for (let i = 0; i < CAST_LIMIT_PER_VOTER; i++) {
      const r = await at(0, () => (i % 2 ? castTps(student) : cast(student, 999)));
      expect([400, 404, 409]).toContain(r.status); // no check-in, no such candidate
    }
    expect(await counted(1)).toBe(CAST_LIMIT_PER_VOTER);
    for (const send of [() => cast(student, 1), () => castTps(student)]) {
      const r = await at(0, send);
      expect([r.status, r.body.code]).toEqual([429, "RATE_LIMITED"]);
      expect(r.body.message).toMatch(/belum pasti/);
    }
    expect(await tally()).toEqual({});
    expect((await at(0, () => cast(lecturer, 1))).status).toBe(200); // nobody else is held up
    expect((await at(40_000, () => cast(student, 1))).status).toBe(200);
    expect(await tally()).toEqual({ 1: 2 });
  });

  test("Retry-After names the seconds left in the minute", async () => {
    await used(1, CAST_LIMIT_PER_VOTER);
    const { dispatch } = await import("../support/dispatch");
    const send = () =>
      dispatch("http://localhost/api/v1/voting/online/cast", {
        method: "POST",
        headers: { cookie: student, origin: "http://127.0.0.1:3000", "content-type": "application/json", "idempotency-key": key() },
        body: JSON.stringify({ election_id: 1, candidate_id: 1 }),
      });
    expect((await at(0, send)).headers.get("retry-after")).toBe("40");
  });

  test("a voter who has voted gets the confirmation however often it is asked for", async () => {
    const k = key();
    const first = await at(0, () => cast(student, 1, k));
    expect(first.status).toBe(200);
    await query("DELETE FROM auth_throttle");
    await used(1, CAST_LIMIT_PER_VOTER + 5);
    const again = await at(0, () => cast(student, 1, k));
    expect([again.status, again.body]).toEqual([200, first.body]);
    const other = await at(0, () => cast(student, 1));
    expect([other.status, other.body.code]).toEqual([409, "ALREADY_VOTED"]);

    await checkin(3, "APPROVED");
    const station = await at(0, () => castTps(lecturer, k));
    expect(station.status).toBe(200);
    await used(3, CAST_LIMIT_PER_VOTER).catch(() => query("UPDATE auth_throttle SET count = $1 WHERE key = '3'", [CAST_LIMIT_PER_VOTER]));
    expect((await at(0, () => castTps(lecturer, k))).body).toEqual(station.body);
    expect(await tally()).toEqual({ 1: 2 });
  });

  test("a malformed request is not counted, and the counter names no choice and no key", async () => {
    await at(0, () => cast(student, 1, null));
    expect(await counted(1)).toBe(0);
    const k = key();
    await at(0, () => cast(student, 1, k));
    const rows = (await query("SELECT * FROM auth_throttle")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bucket: "cast.voter", key: "1", count: 1 });
    expect(JSON.stringify(rows)).not.toContain(k);
  });

  test.runIf(testDb().engine !== "pglite")("one voter's counter locked: another voter's cast does not wait", async () => {
    await used(1, 1);
    const holder = new pg.Client({ connectionString: testDb().url });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM auth_throttle WHERE key = '1' FOR UPDATE");
      let blocked = true;
      const mine = at(0, () => cast(student, 1)).finally(() => (blocked = false));
      expect((await at(0, () => cast(lecturer, 1))).status).toBe(200);
      expect(blocked).toBe(true);
      await holder.query("COMMIT");
      expect((await mine).status).toBe(200);
    } finally {
      await holder.end();
    }
  });
});
