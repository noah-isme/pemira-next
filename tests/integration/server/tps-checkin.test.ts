/**
 * The station flow (plan step 31): every server rule of docs/tps-flow.md section 11 assigned to it, under its name,
 * and the cases of pemira-api/internal/tps/service_test.go and service_checkin_test.go that still apply ("Go: ...").
 * The pairs of the lock table, which need real contention, are in tps-concurrency.test.ts.
 */
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import pg from "pg";
import { inspect } from "node:util";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { discoverRoutes } from "../sweep/registry";
import { testDb } from "../support/db";
import { snapshot } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { act, cancelOwn, castTps, manual, OPERATOR, P, poster, scanStation, scanVoter, secondOperator, status, stored, voterQr } from "../support/tps";
import { api, cast, checkin, enrolMany, key, resetVotes, tally, type Answer } from "../support/voting";

const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { APPROVED_LIFETIME_MS, CHECKIN_LIMIT_PER_IP, CHECKIN_LIMIT_PER_VOTER, PENDING_LIFETIME_MS } = await import("@/config/tps");
const C = await import("@/server/tps/checkin");
const { castAtStation } = await import("@/server/voting/tps-cast");
const { castKeyHash } = await import("@/server/voting/http");

const A = TARGET_SEED.accounts;
/** Voter 1 is the student, 3 the lecturer, 6 the staff member. */
const NIM = { 1: "2000000001", 3: "9000000001", 6: "8000000001" } as const;
let student: string, lecturer: string, staff: string, operator: string, operator2: string, admin: string;

const code = (r: Answer) => [r.status, r.body.code];
const one = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows[0];
const openRows = async (voterId: number) => (await one("SELECT count(*) AS n FROM tps_checkins WHERE voter_id = $1 AND status IN ('PENDING', 'APPROVED')", [voterId])).n;
/** `n` calls at once. One after another on PGlite: its connections share one session and mix up their statements. */
async function atOnce<T>(calls: (() => Promise<T>)[]): Promise<T[]> {
  if (testDb().engine !== "pglite") return Promise.all(calls.map((c) => c()));
  const out: T[] = [];
  for (const c of calls) out.push(await c());
  return out;
}
const after = (ms: number, from: Date | string) => new Date(new Date(from).getTime() + ms);
/** The student (voter 1) at station `tpsId`, through the module, at the clock's time and past the throttle. */
const scanAs = (voterId: number, accountId: number, tpsId = 1) => C.checkInByVoter({ electionId: 1, tpsId, qrId: tpsId, voterId }, { accountId, requestId: "t" });
const castAs = (voterId: number, k = key()) => castAtStation({ electionId: 1, voterId, candidateId: 1, keyHash: castKeyHash(1, voterId, k) });
const ref = (id: number, tpsId = 1) => ({ id, electionId: 1, tpsId });

beforeAll(async () => {
  await loadTargetSeed();
  [student, lecturer, staff, operator, admin] = await Promise.all([A.STUDENT, A.LECTURER, A.STAFF, A.TPS_OPERATOR, A.ADMIN].map((a) => sessionCookie(a.id)));
  operator2 = (await secondOperator()).cookie;
});
beforeEach(async () => {
  await resetVotes();
  await query("DELETE FROM auth_throttle");
  await query("DELETE FROM admin_audit_log");
  await query("UPDATE tps SET status = 'ACTIVE' WHERE election_id = 1");
});

describe(`station visits on ${testDb().engine}`, () => {
  test("a whole visit: scan, queue, approval, cast (Go: ScanQR_ValidQR, ApproveCheckin_Success, FullCheckinFlow)", async () => {
    expect((await status(student)).checkin).toBeNull();
    const s = await scanStation(student);
    expect(s.status).toBe(201);
    expect(s.body.data).toMatchObject({ created: true, checkin: { status: "PENDING", source: "VOTER_SCAN", tps: { id: 1, code: "TPS-01" }, approved_at: null, ended_at: null } });
    const id = s.body.data.checkin.id;
    expect(await stored(id)).toMatchObject({ qr_id: 1, election_id: 1, voter_id: 1 });
    expect(await status(student)).toMatchObject({ election: { id: 1, voting_open: true, tps_enabled: true }, voter: { eligible: true, has_voted: false, voted_tps: null }, checkin: { id, status: "PENDING" } });

    const queue = (await api(operator, "GET", `${P()}/checkins?status=OPEN`)).body.data;
    expect(queue.items).toEqual([expect.objectContaining({ id, status: "PENDING", voter: { id: 1, nim: NIM[1], name: "Mahasiswa Contoh Satu", faculty: "Fakultas Contoh Teknik", study_program: "Teknik Contoh Informatika", cohort_year: 2022 } })]);
    const a = await act(operator, id, "approve");
    expect(a).toMatchObject({ status: 200, body: { data: { checkin: { id, status: "APPROVED", approved_by_name: "Operator TPS Satu", voter: { id: 1 } } } } });
    expect((await one("SELECT checked_in_at FROM election_voters WHERE election_id = 1 AND voter_id = 1")).checked_in_at.toISOString()).toBe(a.body.data.checkin.approved_at);

    const v = await castTps(student, 1);
    expect(v.status).toBe(200);
    expect(v.body.data).toEqual({ voted: true, method: "TPS", voted_at: expect.any(String), tps: { id: 1, name: "TPS Contoh 1" } });
    expect(await status(student)).toMatchObject({ voter: { has_voted: true, voted_method: "TPS", voted_at: v.body.data.voted_at, voted_tps: { id: 1, name: "TPS Contoh 1" } }, checkin: { id, status: "USED" } });
    expect((await api(student, "GET", "/voting/receipt")).body.data).toMatchObject({ has_voted: true, method: "TPS" });
    expect(await tally()).toEqual({ 1: 1 });
  });

  test("the operator scans the dashboard's QR or types the NIM: approved at once; again: the same check-in", async () => {
    const payload = await voterQr(student);
    const first = await scanVoter(operator, payload);
    expect(first).toMatchObject({ status: 201, body: { data: { created: true, checkin: { status: "APPROVED", source: "OPERATOR_SCAN", voter: { nim: NIM[1] } } } } });
    const again = await scanVoter(operator, payload);
    expect(again).toMatchObject({ status: 200, body: { data: { created: false, checkin: { id: first.body.data.checkin.id, status: "APPROVED" } } } });
    const typed = await manual(operator, ` ${NIM[3]} `);
    expect(typed).toMatchObject({ status: 201, body: { data: { checkin: { status: "APPROVED", source: "OPERATOR_MANUAL" } } } });
    expect(await stored(typed.body.data.checkin.id)).toMatchObject({ qr_id: null, approved_by_id: A.TPS_OPERATOR.id });

    // A voter who already waits here is approved in place.
    const waiting = (await scanStation(staff)).body.data.checkin.id;
    expect(await manual(operator, NIM[6])).toMatchObject({ status: 200, body: { data: { created: false, checkin: { id: waiting, status: "APPROVED", source: "VOTER_SCAN" } } } });
    expect((await castTps(staff, 2)).status).toBe(200);
  });

  test("refusals of a check-in write nothing (Go: CheckinScan_InvalidQR, ParseQRPayload_Invalid)", async () => {
    const scan = (qr_payload: unknown, cookie: string | null = student) => api(cookie, "POST", "/tps/checkin/scan", { qr_payload });
    const refused: [string, () => Promise<Answer>, number, string][] = [
      ["anonymous", () => scan(poster(), null), 401, "UNAUTHORIZED"],
      ["an admin", () => scan(poster(), admin), 403, "FORBIDDEN"],
      ["no payload", () => scan(undefined), 422, "VALIDATION_ERROR"],
      ["the old prefix", () => scan("WRONG|TPS01|abc123"), 400, "QR_INVALID"],
      ["missing parts", () => scan("PEMIRA|TPS01"), 400, "QR_INVALID"],
      ["another secret", () => scan("PEMIRA|S1|TPS-01|fixture-tps-qr-secret-0000000002"), 400, "QR_INVALID"],
      ["a NUL", () => scan("PEMIRA|S1|TPS\u0000|x"), 400, "QR_INVALID"],
      ["a voter QR", () => scan("PEMIRA|V1|1|1|1|x"), 400, "QR_WRONG_KIND"],
      ["a voter off the roll", () => manual(operator, "123"), 404, "VOTER_NOT_FOUND"],
      ["no NIM", () => manual(operator, " "), 422, "VALIDATION_ERROR"],
    ];
    for (const [what, call, s, c] of refused) {
      await query("DELETE FROM auth_throttle");
      expect([what, ...code(await call())]).toEqual([what, s, c]);
    }
    const everyWay = async () => [code(await scanStation(student)), code(await manual(operator, NIM[1]))];
    const both = (s: number, c: string) => [[s, c], [s, c]];
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 1");
    expect(await everyWay()).toEqual(both(403, "NOT_ELIGIBLE"));
    expect((await scanStation(student)).body.details).toEqual({ reason: "BLACKLISTED" });
    await query("UPDATE voter_status SET is_eligible = true WHERE election_id = 1");
    await query("UPDATE tps SET status = 'CLOSED' WHERE id = 1");
    expect(await everyWay()).toEqual(both(409, "TPS_INACTIVE"));
    await query("UPDATE elections SET tps_enabled = false WHERE id = 1");
    expect(await everyWay()).toEqual(both(409, "TPS_NOT_ENABLED"));
    await query("UPDATE elections SET status = 'QUIET_PERIOD', voting_start_at = now() + interval '1 day' WHERE id = 1");
    await query("DELETE FROM auth_throttle");
    expect(await everyWay()).toEqual(both(409, "VOTING_NOT_OPEN"));
    await query("UPDATE elections SET status = 'VOTING_CLOSED', voting_start_at = now() - interval '1 day' WHERE id = 1");
    expect(await everyWay()).toEqual(both(409, "VOTING_CLOSED"));
    // A voter of election 1 who is not on election 6's roll, at the module.
    await expect(C.checkInByVoter({ electionId: 6, tpsId: 3, qrId: 1, voterId: 2 }, OPERATOR)).rejects.toMatchObject({ code: "QR_REVOKED" });
    await expect(C.checkInByOperator({ electionId: 6, tpsId: 3, voterId: 2, source: "OPERATOR_SCAN" }, OPERATOR)).rejects.toMatchObject({ status: 403, details: { reason: "NOT_ON_ROLL" } });
    expect((await one("SELECT count(*) AS n FROM tps_checkins")).n).toBe(0);
    expect((await one("SELECT count(*) AS n FROM admin_audit_log")).n).toBe(0);
  });

  test.each(["DRAFT", "QUIET_PERIOD"])("the first check-in at the scheduled start opens the election (%s); one in an election that is not the current one is refused", async (before) => {
    await query("UPDATE elections SET status = $1::election_status, voting_start_at = now() - interval '1 minute' WHERE id = 1", [before]);
    expect((await status(student)).election).toMatchObject({ status: before, voting_open: true });
    expect((await scanStation(student)).status).toBe(201);
    await query("DELETE FROM tps_checkins");
    await query("UPDATE app_settings SET value = '2' WHERE key = 'active_election_id'");
    try {
      expect(code(await scanStation(student))).toEqual([409, "VOTING_NOT_OPEN"]);
    } finally {
      await query("UPDATE app_settings SET value = '1' WHERE key = 'active_election_id'");
    }
  });
});

describe("lifetimes", () => {
  test("tps.rule.pending-expires-10min", async () => {
    const s = (await scanStation(student)).body.data.checkin;
    expect(new Date(s.expires_at)).toEqual(after(PENDING_LIFETIME_MS, s.created_at));
    expect(PENDING_LIFETIME_MS).toBe(600_000);
    const before = await stored(s.id);
    await withClock(new Date(s.expires_at), async () => {
      await expect(C.approveCheckin(ref(s.id), OPERATOR)).rejects.toMatchObject({ status: 409, code: "CHECKIN_EXPIRED" });
      await expect(C.rejectCheckin(ref(s.id), "x", OPERATOR)).rejects.toMatchObject({ code: "CHECKIN_EXPIRED" });
      expect((await status(await sessionCookie(A.STUDENT.id))).checkin).toMatchObject({ id: s.id, status: "EXPIRED", ended_at: null });
    });
    expect(await stored(s.id)).toEqual(before);
    await expect(withClock(after(-1000, s.expires_at), () => C.approveCheckin(ref(s.id), OPERATOR))).resolves.toMatchObject({ status: "APPROVED" });
  });

  test("tps.rule.approved-expires-15min", async () => {
    expect(APPROVED_LIFETIME_MS).toBe(900_000);
    // Approving nine minutes later gives fifteen new minutes, not the rest of the ten.
    const pending = (await scanStation(student)).body.data.checkin;
    const approvedAt = after(9 * 60_000, pending.created_at);
    const approved = await withClock(approvedAt, () => C.approveCheckin(ref(pending.id), OPERATOR));
    expect(approved.expires_at).toEqual(after(APPROVED_LIFETIME_MS, approvedAt));
    const direct = (await manual(operator, NIM[3])).body.data.checkin;
    expect(new Date(direct.expires_at)).toEqual(after(APPROVED_LIFETIME_MS, direct.approved_at));
    for (const [voterId, expires] of [[1, approved.expires_at], [3, direct.expires_at]] as const) {
      await expect(withClock(new Date(expires), () => castAs(voterId))).rejects.toMatchObject({ status: 409, code: "CHECKIN_EXPIRED" });
      await expect(withClock(after(-1000, expires), () => castAs(voterId))).resolves.toMatchObject({ voted: true });
    }
    expect(await tally()).toEqual({ 1: 2 });
  });

  test("tps.rule.approved-expiry-capped-at-voting-end", async () => {
    const end = new Date(Date.now() + 5 * 60_000);
    await query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [end]);
    const pending = (await scanStation(student)).body.data.checkin;
    expect((await act(operator, pending.id, "approve")).body.data.checkin.expires_at).toBe(end.toISOString());
    expect((await manual(operator, NIM[3])).body.data.checkin.expires_at).toBe(end.toISOString());
    // The stored status is still VOTING_OPEN; the end counts inside the transaction.
    await expect(withClock(end, () => castAs(1))).rejects.toMatchObject({ status: 409, code: "VOTING_CLOSED" });
    await query("UPDATE elections SET voting_end_at = NULL WHERE id = 1"); // no end: fifteen minutes
    const free = (await manual(operator, NIM[6])).body.data.checkin;
    expect(new Date(free.expires_at)).toEqual(after(APPROVED_LIFETIME_MS, free.approved_at));
    expect(await tally()).toEqual({});
  });

  test("tps.rule.expiry-is-derived-on-read", async () => {
    const ids = [await checkin(1, "PENDING", -1), await checkin(3, "APPROVED", -1), await checkin(6, "APPROVED", 10)];
    const read = async () => ({
      status: await Promise.all([student, lecturer, staff].map(async (c) => (await status(c)).checkin.status)),
      list: Object.fromEntries((await api(operator, "GET", `${P()}/checkins`)).body.data.items.map((i: { id: number; status: string }) => [i.id, i.status])),
      detail: await Promise.all(ids.map(async (id) => (await api(operator, "GET", `${P()}/checkins/${id}`)).body.data.checkin.status)),
      summary: (await api(operator, "GET", `${P()}/dashboard`)).body.data.summary,
      history: await Promise.all([student, lecturer, staff].map(async (c) => (await api(c, "GET", "/elections/1/me/history")).body.checkins.map((h: { details: string }) => h.details))),
    });
    const rows = await snapshot("user_sessions");
    const states = (last: string) => ({
      status: ["EXPIRED", "EXPIRED", last],
      list: { [ids[0]]: "EXPIRED", [ids[1]]: "EXPIRED", [ids[2]]: last },
      detail: ["EXPIRED", "EXPIRED", last],
      summary: { pending: 0, approved: last === "APPROVED" ? 1 : 0, used: 0, rejected: 0, expired: last === "APPROVED" ? 2 : 3, cancelled: 0 },
      history: ["EXPIRED", "EXPIRED", last].map((s) => [`Status ${s} (TPS 1)`]),
    });
    expect(await read()).toEqual(states("APPROVED"));
    expect(await snapshot("user_sessions")).toEqual(rows);
    // The end of voting expires what is left, by the schedule or by the status, in the same way as votingHasEnded.
    for (const ended of ["voting_end_at = now() - interval '1 second'", "status = 'VOTING_CLOSED', voting_end_at = NULL", "status = 'RECAP', voting_end_at = NULL", "status = 'VOTING_CLOSED', admin_closed_at = now(), voting_end_at = now() + interval '1 day'"]) {
      await query(`UPDATE elections SET ${ended} WHERE id = 1`);
      expect([ended, await read()]).toEqual([ended, states("EXPIRED")]);
      expect(code(await cancelOwn(staff, ids[2]))).toEqual([409, "CHECKIN_EXPIRED"]);
    }
    expect((await one("SELECT count(*) AS n FROM tps_checkins WHERE ended_at IS NOT NULL")).n).toBe(0);
  });

  test("tps.rule.stale-never-blocks-new-checkin", async () => {
    const ways: [string, () => Promise<{ created: boolean }>][] = [
      ["voter scan", () => scanAs(1, A.STUDENT.id, 2)],
      ["operator scan", () => C.checkInByOperator({ electionId: 1, tpsId: 1, voterId: 1, source: "OPERATOR_SCAN" }, OPERATOR)],
      ["manual", () => C.checkInByOperator({ electionId: 1, tpsId: 1, voterId: 1, source: "OPERATOR_MANUAL" }, OPERATOR)],
    ];
    for (const state of ["PENDING", "APPROVED"] as const) {
      for (const [way, create] of ways) {
        await query("DELETE FROM tps_checkins");
        const old = await checkin(1, state, -1);
        expect([state, way, (await create()).created]).toEqual([state, way, true]);
        expect(await stored(old)).toMatchObject({ status: "EXPIRED", cancelled_by: null, ended_at: expect.any(Date) });
        expect(await openRows(1)).toBe(1);
      }
      await query("DELETE FROM tps_checkins");
      await checkin(1, state, -1);
      const many = await atOnce(Array.from({ length: 20 }, () => () => scanAs(1, A.STUDENT.id)));
      expect(many.filter((r) => r.created)).toHaveLength(1);
      expect(new Set(many.map((r) => r.checkin.id)).size).toBe(1);
      expect(await openRows(1)).toBe(1);
    }
  });
});

describe("ending a check-in", () => {
  test("tps.rule.voter-cancel-pending", async () => {
    const { id } = (await scanStation(student)).body.data.checkin;
    expect(code(await cancelOwn(lecturer, id))).toEqual([404, "CHECKIN_NOT_FOUND"]);
    expect(await cancelOwn(student, id)).toMatchObject({ status: 200, body: { data: { checkin: { id, status: "CANCELLED" } } } });
    expect(await stored(id)).toMatchObject({ status: "CANCELLED", cancelled_by: "VOTER" });
    expect((await scanStation(student, 2)).status).toBe(201);
  });

  test("tps.rule.voter-cancel-approved", async () => {
    const { id } = (await manual(operator, NIM[1])).body.data.checkin;
    expect(code(await cancelOwn(lecturer, id))).toEqual([404, "CHECKIN_NOT_FOUND"]);
    expect((await cancelOwn(student, id)).body.data.checkin.status).toBe("CANCELLED");
    expect(code(await castTps(student, 1))).toEqual([409, "CHECKIN_REQUIRED"]);
    expect((await scanStation(student)).status).toBe(201);
  });

  test("tps.rule.cancel-idempotent-and-terminal-conflict", async () => {
    const { id } = (await scanStation(student)).body.data.checkin;
    const first = await cancelOwn(student, id);
    expect((await cancelOwn(student, id)).text).toBe(first.text);
    const approved = (await manual(operator, NIM[1])).body.data.checkin.id;
    const byOperator = await act(operator, approved, "cancel");
    expect(byOperator).toMatchObject({ status: 200, body: { data: { checkin: { status: "CANCELLED" } } } });
    expect((await act(operator, approved, "cancel")).text).toBe(byOperator.text);
    expect((await one("SELECT count(*) AS n FROM admin_audit_log WHERE action = 'tps.checkin.cancel'")).n).toBe(2);

    // A row the voter withdrew is not the operator's to cancel, and a PENDING one is rejected instead.
    expect(await act(operator, id, "cancel")).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_OPEN", details: { current_status: "CANCELLED" } } });
    const pending = (await scanStation(student)).body.data.checkin.id;
    expect(await act(operator, pending, "cancel")).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_OPEN", details: { current_status: "PENDING" } } });
    await act(operator, pending, "reject");
    expect(await cancelOwn(student, pending)).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_OPEN", details: { status: "REJECTED" } } });
    const stale = await checkin(1, "APPROVED", -1);
    expect([code(await cancelOwn(student, stale)), code(await act(operator, stale, "cancel"))]).toEqual([[409, "CHECKIN_EXPIRED"], [409, "CHECKIN_EXPIRED"]]);
    const used = (await manual(operator, NIM[1])).body.data.checkin.id;
    await castTps(student, 1);
    expect(await cancelOwn(student, used)).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_OPEN", details: { status: "USED" } } });
    expect(await act(operator, used, "cancel")).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_OPEN", details: { current_status: "USED" } } });
  });

  test("a rejection keeps its reason, and the voter can check in again at once (Go: RejectCheckin_Success)", async () => {
    const { id } = (await scanStation(student)).body.data.checkin;
    for (const reason of ["", "  ", "x".repeat(141), undefined]) expect(code(await api(operator, "POST", `${P()}/checkins/${id}/reject`, { reason }))).toEqual([422, "VALIDATION_ERROR"]);
    const reason = "é".repeat(140);
    expect(await api(operator, "POST", `${P()}/checkins/${id}/reject`, { reason })).toMatchObject({ status: 200, body: { data: { checkin: { status: "REJECTED", rejection_reason: reason } } } });
    expect((await status(student)).checkin).toMatchObject({ status: "REJECTED", rejection_reason: reason });
    expect(await scanStation(student)).toMatchObject({ status: 201, body: { data: { checkin: { status: "PENDING", rejection_reason: null } } } });
  });
});

describe("what an approval needs besides the check-in", () => {
  test("an active station; an approval already given stays good for the vote", async () => {
    const waiting = (await scanStation(student)).body.data.checkin.id;
    await manual(operator, NIM[3]);
    await query("UPDATE tps SET status = 'CLOSED' WHERE id = 1");
    const before = await stored(waiting);
    expect(code(await act(operator, waiting, "approve"))).toEqual([409, "TPS_INACTIVE"]);
    expect(await stored(waiting)).toEqual(before);
    expect((await castTps(lecturer, 1)).status).toBe(200);
    await query("UPDATE tps SET status = 'ACTIVE' WHERE id = 1");
    expect((await act(operator, waiting, "approve")).status).toBe(200);
  });

  test("the current election", async () => {
    const waiting = (await scanStation(student)).body.data.checkin.id;
    const before = await stored(waiting);
    await query("UPDATE app_settings SET value = '2' WHERE key = 'active_election_id'");
    try {
      expect(code(await act(operator, waiting, "approve"))).toEqual([409, "VOTING_NOT_OPEN"]);
      expect(await stored(waiting)).toEqual(before);
    } finally {
      await query("UPDATE app_settings SET value = '1' WHERE key = 'active_election_id'");
    }
    expect((await act(operator, waiting, "approve")).status).toBe(200);
  });
});

describe("closing voting", () => {
  test("tps.rule.close-expires-all-open", async () => {
    const pending = (await scanStation(student)).body.data.checkin.id;
    const approved = (await manual(operator2, NIM[3], 2)).body.data.checkin.id;
    const rejected = (await scanStation(staff)).body.data.checkin.id;
    await act(operator, rejected, "reject");
    const untouched = await stored(rejected);
    expect((await api(admin, "POST", "/admin/elections/1/actions/close-voting")).status).toBe(200);
    const { admin_closed_at } = await one("SELECT admin_closed_at FROM elections WHERE id = 1");
    for (const id of [pending, approved]) expect(await stored(id)).toMatchObject({ status: "EXPIRED", ended_at: admin_closed_at, cancelled_by: null });
    expect(await stored(rejected)).toEqual(untouched);
    expect(await status(lecturer)).toMatchObject({ election: { voting_open: false }, checkin: { id: approved, status: "EXPIRED" } });
    expect([code(await castTps(lecturer, 1)), code(await scanStation(student)), code(await act(operator, pending, "approve"))]).toEqual(Array(3).fill([409, "VOTING_CLOSED"]));
  });
});

describe("one open check-in, one vote", () => {
  test("tps.rule.one-open-checkin-per-voter", async () => {
    // Also Go: CheckinScan_ExistingPending and ConcurrentCheckins_RaceCondition.
    const all = await atOnce(Array.from({ length: 50 }, () => () => scanAs(1, A.STUDENT.id)));
    expect(all.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(all.map((r) => r.checkin.id)).size).toBe(1);
    expect((await one("SELECT count(*) AS n FROM tps_checkins")).n).toBe(1);
    expect(await scanStation(student, 2)).toMatchObject({ status: 409, body: { code: "CHECKIN_EXISTS", details: { tps: { id: 1, code: "TPS-01", name: "TPS Contoh 1" }, status: "PENDING" } } });
    expect(code(await manual(operator2, NIM[1], 2))).toEqual([409, "CHECKIN_EXISTS"]);

    // Two stations at once, over the API: one wins, the other is told so, and nothing is a server error.
    await query("DELETE FROM tps_checkins");
    const race = await atOnce([1, 2, 1, 2].map((tps) => () => scanStation(student, tps)));
    expect(race.map((r) => r.status).sort()).toEqual([200, 201, 409, 409]);
    expect(await openRows(1)).toBe(1);
  });

  test("tps.rule.checkin-refused-after-voted", async () => {
    const everyWay = async () => [await scanStation(student), await scanVoter(operator, payload), await manual(operator, NIM[1])];
    let payload = await voterQr(student);
    const online = await cast(student, 1);
    let refused = await everyWay();
    expect(refused.map(code)).toEqual(Array(3).fill([409, "ALREADY_VOTED"]));
    expect(refused[0].body.details).toEqual({ method: "ONLINE", voted_at: online.body.data.voted_at });
    expect(refused[2].body.details).toBeUndefined(); // the operator does not learn when or how

    await resetVotes();
    payload = await voterQr(student);
    const { id } = (await manual(operator, NIM[1])).body.data.checkin;
    await castTps(student, 1);
    refused = await everyWay();
    expect(refused.map(code)).toEqual(Array(3).fill([409, "ALREADY_VOTED"]));
    expect(await act(operator, id, "approve")).toMatchObject({ status: 409, body: { code: "CHECKIN_NOT_PENDING", details: { current_status: "USED" } } });
    // No path leaves an open row beside a vote; if one existed, approving it would still be refused.
    const orphan = await checkin(1, "PENDING");
    expect(code(await act(operator, orphan, "approve"))).toEqual([409, "ALREADY_VOTED"]);
    expect(await tally()).toEqual({ 1: 1 });
  });

  test("tps.rule.cast-requires-approved-unexpired-checkin", async () => {
    const refused = async (s: number, c: string) => {
      expect(code(await castTps(student, 1))).toEqual([s, c]);
      expect(await tally()).toEqual({});
    };
    await refused(409, "CHECKIN_REQUIRED");
    const { id } = (await scanStation(student)).body.data.checkin;
    await refused(409, "CHECKIN_REQUIRED");
    await act(operator, id, "reject");
    await refused(409, "CHECKIN_REQUIRED");
    await checkin(3, "APPROVED"); // somebody else's
    await refused(409, "CHECKIN_REQUIRED");
    const stale = await checkin(1, "APPROVED", -1);
    await refused(409, "CHECKIN_EXPIRED");
    expect(await stored(stale)).toMatchObject({ status: "APPROVED", used_at: null });
    // After expiry the voter checks in again at once, at another station; the vote is that station's, whatever the body says.
    expect((await manual(operator2, NIM[1], 2)).status).toBe(201);
    expect(code(await castTps(student, 1, null))).toEqual([400, "VALIDATION_ERROR"]);
    expect(code(await castTps(student, 0))).toEqual([422, "VALIDATION_ERROR"]);
    for (const c of [3, 4, 999]) await expect(castTps(student, c)).resolves.toMatchObject({ status: 422, body: { code: "CANDIDATE_INVALID" } });
    await query("UPDATE candidates SET deleted_at = now() WHERE id = 2");
    try {
      expect(code(await castTps(student, 2))).toEqual([422, "CANDIDATE_INVALID"]);
    } finally {
      await query("UPDATE candidates SET deleted_at = NULL WHERE id = 2");
    }
    await query("UPDATE elections SET tps_enabled = false WHERE id = 1");
    await refused(409, "TPS_NOT_ENABLED");
    await query("UPDATE elections SET tps_enabled = true WHERE id = 1");
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 1");
    await refused(403, "NOT_ELIGIBLE");
    await query("UPDATE voter_status SET is_eligible = true WHERE election_id = 1 AND voter_id = 1");
    const r = await api(student, "POST", "/voting/tps/cast", { candidate_id: 1, tps_id: 1 }, { "idempotency-key": key() });
    expect(r.body.data).toMatchObject({ voted: true, tps: { id: 2 } });
    expect(await one("SELECT tps_id, channel::text AS channel FROM votes WHERE election_id = 1")).toEqual({ tps_id: 2, channel: "TPS" });
    expect(code(await castTps(operator, 1))).toEqual([403, "FORBIDDEN"]);
  });

  test("tps.rule.cast-marks-used-same-tx", async () => {
    const { id } = (await manual(operator, NIM[1])).body.data.checkin;
    // A cast that fails at the ballot leaves the check-in and the voter as they were.
    expect((await castTps(student, 3)).status).toBe(422);
    expect(await stored(id)).toMatchObject({ status: "APPROVED", used_at: null, ended_at: null });
    const k = key();
    const { voted_at } = (await castTps(student, 1, k)).body.data;
    const vs = await one("SELECT xmin::text AS tx, voted_at, tps_id, voting_method::text AS m, cast_idempotency_key_hash AS h FROM voter_status WHERE election_id = 1 AND voter_id = 1");
    expect(vs).toMatchObject({ tps_id: 1, m: "TPS", h: castKeyHash(1, 1, k) });
    expect(vs.voted_at.toISOString()).toBe(voted_at);
    expect(await one("SELECT status::text AS status, used_at, ended_at, xmin::text AS tx FROM tps_checkins WHERE id = $1", [id])).toEqual({ status: "USED", used_at: vs.voted_at, ended_at: vs.voted_at, tx: vs.tx });
    expect((await one("SELECT xmin::text AS tx FROM votes WHERE election_id = 1")).tx).toBe(vs.tx);
    const vote = await one("SELECT token_hash, extract(epoch FROM cast_at)::bigint AS day FROM votes WHERE election_id = 1");
    expect(vote.token_hash).toMatch(/^bl_[0-9a-f]{32}$/);
    expect((vote.day + 25_200) % 86_400).toBe(0);
  });

  test("tps.rule.cast-retry-same-key-confirmation", async () => {
    await manual(operator, NIM[1]);
    const k = key();
    const lost = await castTps(student, 2, k); // committed; the client never sees this answer
    const retry = await castTps(student, 2, k);
    expect([retry.status, retry.text]).toEqual([200, lost.text]);
    expect(Object.keys(retry.body.data).sort()).toEqual(["method", "tps", "voted", "voted_at"]);
    expect(await tally()).toEqual({ 2: 1 });
  });

  test("tps.rule.cast-retry-different-key-already-voted", async () => {
    await manual(operator, NIM[1]);
    const { voted_at } = (await castTps(student, 2)).body.data;
    for (const r of [await castTps(student, 1), await cast(student, 1)]) {
      expect(code(r)).toEqual([409, "ALREADY_VOTED"]);
      expect(r.body.details).toEqual({ method: "TPS", voted_at });
    }
    expect(await tally()).toEqual({ 2: 1 });
  });

  test("tps.rule.cast-idempotency-before-checkin-check", async () => {
    const c = (await manual(operator, NIM[1])).body.data.checkin;
    const k = key();
    const first = await castTps(student, 1, k);
    expect((await stored(c.id)).status).toBe("USED");
    const late = await withClock(after(60_000, c.expires_at), async () => castTps(await sessionCookie(A.STUDENT.id), 1, k));
    expect([late.status, late.text]).toEqual([200, first.text]);
    await query("UPDATE elections SET status = 'VOTING_CLOSED' WHERE id = 1");
    expect((await castTps(student, 1, k)).text).toBe(first.text);
    expect(await tally()).toEqual({ 1: 1 });
  });
});

describe("codes", () => {
  test("tps.rule.voter-qr-tampered-or-wrong-kind-refused", async () => {
    const payload = await voterQr(student);
    const p = payload.split("|");
    const cases: [string, string, string][] = [
      ["mac", payload.slice(0, -1) + (payload.endsWith("A") ? "B" : "A"), "QR_INVALID"],
      ["another voter", [p[0], p[1], p[2], "3", p[4], p[5]].join("|"), "QR_INVALID"],
      ["another election", [p[0], p[1], "6", p[3], p[4], p[5]].join("|"), "QR_INVALID"],
      ["a station QR", poster(), "QR_WRONG_KIND"],
      ["the legacy token", "vqr_12ab34cd_1_1", "QR_INVALID"],
      ["the legacy fields", "E:1|V:1|T:1", "QR_INVALID"],
    ];
    for (const [what, qr, c] of cases) expect([what, ...code(await scanVoter(operator, qr))]).toEqual([what, 400, c]);
    // Right for its own election, at a station of another one.
    expect(code(await api(admin, "POST", `${P(3, 6)}/checkin/scan`, { qr_payload: payload }))).toEqual([400, "QR_INVALID"]);
    const late = await withClock(after(121_000, new Date()), async () => scanVoter(await sessionCookie(A.TPS_OPERATOR.id), payload));
    expect(code(late)).toEqual([400, "QR_EXPIRED"]);
    expect((await one("SELECT count(*) AS n FROM tps_checkins")).n).toBe(0);
    expect((await scanVoter(operator, payload)).status).toBe(201);
  });

  test("tps.rule.station-qr-revoked-scan-refused", async () => {
    const station = (await api(admin, "POST", "/admin/tps", { election_id: 1, code: "TPS-R", name: "Rotasi", location: "Aula" })).body.id;
    await api(admin, "POST", `/admin/tps/${station}/qr/rotate`);
    const print = async () => (await api(admin, "GET", `/admin/tps/${station}/qr/print`)).body.qr_payload;
    const old = await print();
    const scan = (cookie: string, qr_payload: string) => api(cookie, "POST", "/tps/checkin/scan", { qr_payload });
    const waiting = (await scan(student, old)).body.data.checkin.id;
    const oldId = (await stored(waiting)).qr_id as number;
    await api(admin, "POST", `/admin/tps/${station}/qr/rotate`);
    expect(code(await scan(lecturer, old))).toEqual([400, "QR_REVOKED"]);
    // Rotated between the resolution of the code and the transaction.
    await expect(C.checkInByVoter({ electionId: 1, tpsId: station, qrId: oldId, voterId: 3 }, OPERATOR)).rejects.toMatchObject({ code: "QR_REVOKED" });
    expect((await scan(lecturer, await print())).status).toBe(201);
    expect((await act(admin, waiting, "approve", station)).status).toBe(200); // a row that already waits stays valid
  });

  test("tps.rule.day-code-operator-forbidden", async () => {
    const routes = discoverRoutes().filter((r) => /code/.test(r.template) && r.template.includes("/admin/"));
    expect(routes.map((r) => r.template)).toContain("/api/v1/admin/voters/{voterID}/reset-code");
    const ids: Record<string, string> = { electionID: "1", voterID: "1" };
    let refused = 0;
    for (const r of routes) {
      const mod = (await import(r.file)) as Record<string, ((q: Request, c: unknown) => Promise<Response>) | undefined>;
      for (const method of ["GET", "POST", "DELETE"] as const) {
        if (!mod[method]) continue;
        const url = `http://localhost${r.template.replace(/\{(\w+)\}/g, (_m, n: string) => ids[n] ?? "1")}`;
        const res = await mod[method]!(new Request(url, { method, headers: { cookie: operator, origin: "http://localhost", "x-expected-account": String(A.TPS_OPERATOR.id) } }), { params: Promise.resolve(Object.fromEntries(r.params.map((p) => [p, ids[p] ?? "1"]))) });
        expect([r.template, method, res.status]).toEqual([r.template, method, 403]);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(0);
    expect((await one("SELECT count(*) AS n FROM account_tokens")).n).toBe(0);
  });

  test("tps.rule.checkin-throttled", async () => {
    expect([CHECKIN_LIMIT_PER_VOTER, CHECKIN_LIMIT_PER_IP]).toEqual([10, 300]);
    const minute = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 60_000); // the start of a window that holds the whole test
    await withClock(minute, async () => {
      const [me, other, op] = [await sessionCookie(A.STUDENT.id), await sessionCookie(A.LECTURER.id), await sessionCookie(A.TPS_OPERATOR.id)];
      const scan = (cookie: string, qr_payload: string) => api(cookie, "POST", "/tps/checkin/scan", { qr_payload });
      // Counted before the code is looked at, so wrong codes use the attempts up and a right one is refused then.
      for (let i = 0; i < 10; i++) expect(code(await scan(me, `PEMIRA|S1|TPS-01|guess-${i}`))).toEqual([400, "QR_INVALID"]);
      const refused = await scan(me, poster());
      expect(code(refused)).toEqual([429, "RATE_LIMITED"]);
      expect((await scan(other, poster())).status).toBe(201);
      // The operator's attempts are the operator's: the voter's limit does not stop them, their own does.
      expect((await manual(op, NIM[1])).status).toBe(201);
      for (let i = 1; i < 10; i++) expect((await manual(op, NIM[1])).status).toBe(200);
      expect(code(await manual(op, NIM[1]))).toEqual([429, "RATE_LIMITED"]);
      const forged = `PEMIRA|V1|1|6|${Math.floor(minute.getTime() / 1000) + 100}|${"A".repeat(26)}`;
      for (let i = 0; i < 10; i++) expect(code(await scanVoter(op, forged))).toEqual([400, "QR_INVALID"]);
      expect(code(await scanVoter(op, forged))).toEqual([429, "RATE_LIMITED"]);
      // The address.
      await query("UPDATE auth_throttle SET count = 300 WHERE bucket = 'tps_checkin.ip'");
      expect(code(await manual(op, "nobody"))).toEqual([429, "RATE_LIMITED"]);
    });
    const { takeCheckinAttempt } = await import("@/server/tps/panel-http");
    await withClock(after(59_000, minute), async () => {
      await expect(takeCheckinAttempt(new Request("http://localhost"), "self:1")).rejects.toMatchObject({ headers: { "Retry-After": "1" } });
    });
    await expect(withClock(after(60_000, minute), () => takeCheckinAttempt(new Request("http://localhost"), "self:1"))).resolves.toBeUndefined();
  });
});

describe("the operator panel", () => {
  test("tps.rule.operator-scope-station", async () => {
    const id = (await scanStation(student, 2)).body.data.checkin.id; // waits at station 2
    const before = await stored(id);
    const calls: [string, string, unknown?][] = [
      ["GET", "/dashboard"],
      ["GET", "/checkins"],
      ["GET", `/checkins/${id}`],
      ["GET", "/stats/timeline"],
      ["POST", "/checkin/scan", { qr_payload: await voterQr(lecturer) }],
      ["POST", "/checkin/manual", { nim: NIM[3] }],
      ["POST", `/checkins/${id}/approve`],
      ["POST", `/checkins/${id}/reject`, { reason: "x" }],
      ["POST", `/checkins/${id}/cancel`],
    ];
    const templates = discoverRoutes().filter((r) => /\/tps\/\{tpsID\}\/(dashboard|checkin|stats)/.test(r.template));
    expect(templates).toHaveLength(calls.length); // a new panel route belongs in the list above
    for (const [method, path, body] of calls) {
      const as = async (cookie: string | null, prefix: string) => [method, path, ...code(await api(cookie, method, prefix + path, body))];
      expect(await as(operator, P(2))).toEqual([method, path, 403, "TPS_ACCESS_DENIED"]);
      expect(await as(student, P(2))).toEqual([method, path, 403, "FORBIDDEN"]);
      expect(await as(null, P(2))).toEqual([method, path, 401, "UNAUTHORIZED"]);
      // Station 2's check-in through the operator's own station, and a station that is not of the election.
      if (path.startsWith("/checkins/")) expect(await as(operator, P(1))).toEqual([method, path, 404, "CHECKIN_NOT_FOUND"]);
      expect((await api(admin, method, P(2, 6) + path, path.endsWith("/scan") ? { qr_payload: poster() } : body)).status).toBe(path.endsWith("/scan") ? 400 : 404);
    }
    expect(code(await api(admin, "POST", `${P(2, 6)}/checkin/manual`, { nim: NIM[3] }))).toEqual([404, "TPS_NOT_FOUND"]); // the station before the NIM
    expect(await stored(id)).toEqual(before);
    expect((await one("SELECT count(*) AS n FROM tps_checkins")).n).toBe(1);
    expect((await act(operator2, id, "approve", 2)).status).toBe(200);
  });

  test("assignments: an operator's station, every active station for an admin", async () => {
    const get = async (cookie: string) => (await api(cookie, "GET", "/tps-panel/assignments")).body.data?.items.map((i: { election_id: number; tps: { code: string } }) => [i.election_id, i.tps.code]);
    expect(await get(operator)).toEqual([[1, "TPS-01"]]);
    await query("UPDATE tps SET status = 'CLOSED' WHERE id = 2");
    expect(await get(admin)).not.toContainEqual([1, "TPS-02"]);
    expect(await get(operator2)).toEqual([[1, "TPS-02"]]);
    expect(code(await api(student, "GET", "/tps-panel/assignments"))).toEqual([403, "FORBIDDEN"]);
  });

  test("dashboard, history pages and timeline show what happened", async () => {
    const people = await enrolMany(7);
    const base = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3 * 3_600_000 + 5 * 60_000);
    const at = <T>(minutes: number, fn: () => Promise<T>) => withClock(after(minutes * 60_000, base), fn);
    const ids: number[] = [];
    for (const [i, p] of people.entries()) ids.push((await at(i, () => scanAs(p.voterId, p.accountId))).checkin.id);
    // 0 used, 1 rejected, 2 cancelled by the operator, 3 cancelled by the voter, 4 approved and run out, 5 and 6 run out waiting
    for (const i of [0, 2, 4]) await at(8, () => C.approveCheckin(ref(ids[i]), OPERATOR));
    await at(8.5, () => C.rejectCheckin(ref(ids[1]), "x", OPERATOR));
    await at(9, () => C.cancelByOperator(ref(ids[2]), OPERATOR));
    await at(9.5, () => C.cancelByVoter(ids[3], people[3].voterId, OPERATOR));
    await at(10, () => castAs(people[0].voterId));
    const last = await checkin(1, "PENDING");

    const d = (await api(operator, "GET", `${P()}/dashboard`)).body.data;
    expect(d).toMatchObject({
      election: { id: 1, status: "VOTING_OPEN" },
      tps: { id: 1, code: "TPS-01", name: "TPS Contoh 1", location: "Gedung Contoh A", status: "ACTIVE", open_time: "07:00:00", close_time: "17:00:00" },
      me: { user_id: 2, name: "Operator TPS Satu", role: "TPS_OPERATOR" },
      summary: { pending: 1, approved: 0, used: 1, rejected: 1, expired: 3, cancelled: 2 },
    });
    expect(d.last_activity_at).toBe(((await stored(last)).created_at as Date).toISOString());

    const list = async (q: string) => (await api(operator, "GET", `${P()}/checkins?${q}`)).body.data;
    const all = (await list("status=ALL")).items.map((i: { id: number }) => i.id);
    // Latest change first; one that ran out changed when it did.
    expect(all).toEqual([last, ids[4], ids[6], ids[5], ids[0], ids[3], ids[2], ids[1]]);
    const paged: number[] = [];
    for (let before: number | null = null; ; ) {
      const page = await list(`limit=3${before ? `&before=${before}` : ""}`);
      expect(page.summary).toEqual(d.summary);
      paged.push(...page.items.map((i: { id: number }) => i.id));
      if ((before = page.next_before) === null) break;
    }
    expect(paged).toEqual(all);
    expect((await list("status=EXPIRED")).items.map((i: { id: number }) => i.id)).toEqual([ids[4], ids[6], ids[5]]);
    const newer = await checkin(3, "APPROVED");
    expect((await list("status=OPEN")).items.map((i: { id: number }) => i.id)).toEqual([last, newer]); // oldest first
    expect((await list("status=OPEN&limit=1")).next_before).toBe(last);
    expect((await list(`status=OPEN&limit=1&before=${last}`)).items.map((i: { id: number }) => i.id)).toEqual([newer]);
    for (const q of ["status=X", "limit=0", "limit=201", "before=x"]) expect(code(await api(operator, "GET", `${P()}/checkins?${q}`))).toEqual([400, "VALIDATION_ERROR"]);

    const { points } = (await api(operator, "GET", `${P()}/stats/timeline`)).body.data;
    expect(points[0]).toEqual({ hour: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:00:00\+07:00$/), checked_in: 3, voted: 1 });
    expect(new Date(points[0].hour)).toEqual(new Date(Math.floor(base.getTime() / 3_600_000) * 3_600_000));
  });

  test("tps.rule.poll-endpoints-read-only-bounded", async () => {
    const people = await enrolMany8();
    for (const p of people) await checkin(p, "PENDING");
    await checkin(1, "PENDING", -1);
    const rows = await snapshot();
    const original = pg.Client.prototype.query;
    const statements: string[] = [];
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      statements.push(typeof args[0] === "string" ? args[0] : (args[0] as { text: string }).text);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      for (const [cookie, path] of [[student, "/voting/tps/status"], [operator, `${P()}/checkins?status=OPEN`]]) {
        statements.length = 0;
        const r = await api(cookie, "GET", path);
        expect(r.status).toBe(200);
        expect([path, statements.length]).toEqual([path, 2]);
        for (const s of statements) expect(s).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR (KEY )?SHARE|BEGIN)\b/i);
        expect(Buffer.byteLength(r.text)).toBeLessThan(5 * 1024);
      }
    } finally {
      pg.Client.prototype.query = original;
    }
    expect(await snapshot()).toEqual(rows);
  });

  test("the status finds the same current election as the rest of the app", async () => {
    const { getCurrentElection } = await import("@/server/election/public");
    const saved = (await query<{ id: number; status: string }>("SELECT id, status::text AS status FROM elections")).rows;
    const setting = (v: string) => query("UPDATE app_settings SET value = $1 WHERE key = 'active_election_id'", [v]);
    const agree = async (what: string) => expect([what, (await status(student)).election.id]).toEqual([what, (await getCurrentElection()).id]);
    try {
      for (const v of ["1", "6", " 3 ", "2x", "999", "0", "-1", "none"]) {
        await setting(v);
        await agree(`setting ${v}`);
      }
      for (const s of ["VOTING_OPEN", "CAMPAIGN", "REGISTRATION"]) {
        await query("UPDATE elections SET status = CASE WHEN id IN (3, 5) THEN $1 ELSE 'RECAP' END::election_status", [s]);
        await agree(s);
      }
      await query("UPDATE elections SET status = CASE WHEN id = 6 THEN 'ARCHIVED' ELSE 'DRAFT' END::election_status");
      await agree("only drafts");
    } finally {
      for (const e of saved) await query("UPDATE elections SET status = $2::election_status WHERE id = $1", [e.id, e.status]);
      await setting("1");
    }
  });
});

let more = 0;
/** Eight more voters on the roll, without accounts. */
async function enrolMany8(): Promise<number[]> {
  const r = await query<{ id: number }>("INSERT INTO voters (nim, name, voter_type, faculty_name, study_program_name) SELECT 'P31' || $1 || i, 'Pemilih Antre ' || i, 'STUDENT', 'Fakultas Contoh Teknik', 'Teknik Contoh Informatika' FROM generate_series(1, 8) i RETURNING id", [String(++more)]);
  const ids = r.rows.map((x) => x.id);
  await query("INSERT INTO election_voters (election_id, voter_id, nim, status) SELECT 1, id, nim, 'VERIFIED' FROM voters WHERE id = ANY($1::bigint[])", [ids]);
  await query("INSERT INTO voter_status (election_id, voter_id) SELECT 1, unnest($1::bigint[])", [ids]);
  return ids;
}

describe("what is written and said", () => {
  test("tps.rule.audit-rows-for-checkin-actions", async () => {
    const rows = async () => (await query("SELECT action, actor_account_id AS actor, entity_type, entity_id, metadata, request_id FROM admin_audit_log ORDER BY id")).rows;
    const a = (await scanStation(student)).body.data.checkin.id;
    await scanStation(student); // returned, not written
    await act(operator, a, "approve");
    await cancelOwn(student, a);
    const b = (await scanStation(student)).body.data.checkin.id;
    await act(operator, b, "reject");
    const c = (await manual(operator, NIM[1])).body.data.checkin.id;
    await act(operator, c, "cancel");
    const d = (await scanStation(student)).body.data.checkin.id;
    await manual(operator, NIM[1]); // the scan that acts as an approval
    await act(operator, d, "approve"); // refused
    await castTps(student, 1);
    const at = { election_id: 1, tps_id: 1 };
    const [voter, op] = [A.STUDENT.id, A.TPS_OPERATOR.id];
    const written = await rows();
    expect(written.map((r) => [r.action, r.actor, r.metadata])).toEqual([
      ["tps.checkin.create", voter, { ...at, checkin_id: a, source: "VOTER_SCAN", status: "PENDING" }],
      ["tps.checkin.approve", op, { ...at, checkin_id: a }],
      ["tps.checkin.cancel", voter, { ...at, checkin_id: a, by: "VOTER" }],
      ["tps.checkin.create", voter, { ...at, checkin_id: b, source: "VOTER_SCAN", status: "PENDING" }],
      ["tps.checkin.reject", op, { ...at, checkin_id: b, reason: "Identitas tidak sesuai" }],
      ["tps.checkin.create", op, { ...at, checkin_id: c, source: "OPERATOR_MANUAL", status: "APPROVED" }],
      ["tps.checkin.cancel", op, { ...at, checkin_id: c, by: "OPERATOR" }],
      ["tps.checkin.create", voter, { ...at, checkin_id: d, source: "VOTER_SCAN", status: "PENDING" }],
      ["tps.checkin.approve", op, { ...at, checkin_id: d, by: "OPERATOR_MANUAL" }],
    ]);
    for (const r of written) expect(r).toMatchObject({ entity_type: "voter", entity_id: "1", request_id: expect.any(String) });
    expect(JSON.stringify(written)).not.toMatch(/candidate/i);
  });

  test("tps.rule.no-candidate-in-tps-responses", async () => {
    await query(`INSERT INTO candidates (id, election_id, number, name, status) VALUES (987654321, 1, 77, 'Zaitun-Unik Calon', 'PUBLISHED') ON CONFLICT DO NOTHING`);
    const cookies = [student, lecturer, staff, operator, operator2, admin, await sessionCookie(A.SUPER_ADMIN.id)];
    const answers: Answer[] = [];
    const say = async (r: Promise<Answer>) => {
      answers.push(await r);
      return answers[answers.length - 1];
    };
    const readAll = async (id: number) => {
      const paths = ["/voting/tps/status", "/voters/me/tps/qr", "/voting/receipt", "/tps-panel/assignments", ...["/dashboard", "/checkins", "/checkins?status=OPEN", `/checkins/${id}`, "/stats/timeline"].map((p) => P() + p)];
      for (const c of cookies) for (const p of paths) await say(api(c, "GET", p));
    };
    const id = (await say(scanStation(student))).body.data.checkin.id;
    await readAll(id);
    await say(act(operator, id, "approve"));
    await say(manual(operator, NIM[3]));
    await say(cancelOwn(lecturer, (await status(lecturer)).checkin.id));
    await say(castTps(student, 987654320));
    const k = key();
    expect((await say(castTps(student, 987654321, k))).status).toBe(200);
    await say(castTps(student, 987654321, k));
    await say(castTps(student, 987654321));
    for (const action of ["approve", "reject", "cancel"] as const) await say(act(operator, id, action));
    await say(scanStation(student));
    await say(manual(operator, NIM[1]));
    await readAll(id);
    expect(answers.filter((r) => r.status === 200).length).toBeGreaterThan(50);
    for (const r of answers) {
      expect(r.text).not.toMatch(/98765432|Zaitun|Calon|"candidate|"vote_id|bl_[0-9a-f]/);
      expect(r.status).toBeLessThan(500);
    }
    await resetVotes();
    await query("DELETE FROM candidates WHERE id = 987654321");
  });

  test("a server error of the station cast reaches neither the client nor the log with the ballot", async () => {
    await manual(operator, NIM[1]);
    await query("DELETE FROM admin_audit_log");
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => inspect(x, { depth: 6 })).join(" ")));
    await query("CREATE FUNCTION public.test_break_vote() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.cast_at := NEW.cast_at + interval '1 second'; RETURN NEW; END $$");
    await query("CREATE TRIGGER test_break_vote BEFORE INSERT ON votes FOR EACH ROW EXECUTE FUNCTION public.test_break_vote()");
    try {
      const failed = await castTps(student, 2);
      expect(code(failed)).toEqual([500, "INTERNAL_ERROR"]);
      expect(failed.text).not.toMatch(/candidate|bl_|votes/);
    } finally {
      await query("DROP TRIGGER test_break_vote ON votes");
      await query("DROP FUNCTION public.test_break_vote()");
      spy.mockRestore();
    }
    expect(lines.join("\n")).toMatch(/SQLSTATE 23514/);
    expect(lines.join("\n")).not.toMatch(/candidate|bl_[0-9a-f]|Failing row/i);
    expect(await query("SELECT action, metadata FROM admin_audit_log").then((r) => r.rows)).toEqual([{ action: "voting.tps_cast.server_error", metadata: { status: 500, method: "POST", path: "/api/v1/voting/tps/cast" } }]);
    expect((await status(student)).checkin.status).toBe("APPROVED"); // nothing was written: the voter can try again
    expect((await castTps(student, 2)).status).toBe(200);
  });
});
