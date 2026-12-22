/**
 * Online voting (plan step 22) on the seeded target schema: the cast and its refusals, the idempotency key, the end
 * of voting, check-ins, the receipt, the signature, the voter QR, and what logs and answers may say.
 * What needs real lock contention is in voting-concurrency.test.ts; the stored-data attacks are in tests/secrecy/.
 */
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { findPerCandidateCounts } from "../../contract/lib/per-candidate";
import { discoverRoutes } from "../sweep/registry";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";
import { api, cast, checkin, key, png, pngUrl, resetVotes, tally, total } from "../support/voting";

const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { castOnline } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");
const { buildVoterQr, verifyVoterQr } = await import("@/server/voting/voter-qr");

const A = TARGET_SEED.accounts;
let student: string, lecturer: string, staff: string, admin: string;
let stub: Awaited<ReturnType<typeof startStorageStub>>;

const one = async (sql: string, params: unknown[] = []) => (await query(sql, params)).rows[0];
const code = (r: { status: number; body: Record<string, unknown> }) => [r.status, r.body.code];
const setEnd = (at: Date) => query("UPDATE elections SET voting_end_at = $1 WHERE id = 1", [at]);
const objects = async () => (await (await fetch(`${stub.url}/__uploads`)).json()) as { path: string; bytes: number }[];

beforeAll(async () => {
  stub = await startStorageStub();
  await loadTargetSeed();
  student = await sessionCookie(A.STUDENT.id);
  lecturer = await sessionCookie(A.LECTURER.id);
  staff = await sessionCookie(A.STAFF.id);
  admin = await sessionCookie(A.ADMIN.id);
});
afterAll(() => stub?.stop());
beforeEach(async () => {
  await resetVotes();
  await fetch(`${stub.url}/__reset`, { method: "POST" });
});

describe(`online cast on ${testDb().engine}`, () => {
  test("a vote is recorded once, on both sides; the answer is time and method only", async () => {
    const k = key();
    const r = await cast(student, 2, k);
    expect(r.status).toBe(200);
    expect(Object.keys(r.body.data).sort()).toEqual(["method", "voted", "voted_at"]);
    expect(r.body.data).toMatchObject({ voted: true, method: "ONLINE" });
    expect(await tally()).toEqual({ 2: 1 });
    const vs = await one("SELECT has_voted, voting_method::text AS m, tps_id, voted_at, cast_idempotency_key_hash AS h FROM voter_status WHERE election_id = 1 AND voter_id = 1");
    expect(vs).toMatchObject({ has_voted: true, m: "ONLINE", tps_id: null, h: castKeyHash(1, 1, k) });
    expect(vs.voted_at.toISOString()).toBe(r.body.data.voted_at);
    expect((await one("SELECT voted_at FROM election_voters WHERE election_id = 1 AND voter_id = 1")).voted_at).toEqual(vs.voted_at);
    const vote = await one("SELECT token_hash, channel::text AS channel, tps_id, extract(epoch FROM cast_at)::bigint AS day FROM votes WHERE election_id = 1");
    expect(vote).toMatchObject({ channel: "ONLINE", tps_id: null });
    expect(vote.token_hash).toMatch(/^bl_[0-9a-f]{32}$/);
    expect((vote.day + 25_200) % 86_400).toBe(0);
  });

  test("a lost response: the retry with the same key gets the confirmation, another key gets ALREADY_VOTED with it", async () => {
    const k = key();
    await cast(student, 1, k); // committed; the client never sees this answer
    const retry = await cast(student, 1, k);
    const { voted_at } = await one("SELECT voted_at FROM voter_status WHERE election_id = 1 AND voter_id = 1");
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ data: { voted: true, method: "ONLINE", voted_at: voted_at.toISOString() } });
    const other = await cast(student, 2, key());
    expect(other.status).toBe(409);
    expect(other.body).toMatchObject({ code: "ALREADY_VOTED", details: { method: "ONLINE", voted_at: voted_at.toISOString() } });
    expect(Object.keys(other.body.details).sort()).toEqual(["method", "voted_at"]);
    expect(await tally()).toEqual({ 1: 1 });

    // Also once voting has ended, and never for another voter who sends the same key.
    await setEnd(new Date(Date.now() - 1000));
    expect((await cast(student, 1, k)).status).toBe(200);
    expect(code(await cast(lecturer, 1, k))).toEqual([400, "ELECTION_NOT_OPEN"]);
    expect(await tally()).toEqual({ 1: 1 });
  });

  test("refusals write nothing", async () => {
    const rows: [string, Promise<{ status: number; body: Record<string, unknown> }>, number, string][] = [
      ["anonymous", cast(null, 1), 401, "UNAUTHORIZED"],
      ["an account without a voter", cast(admin, 1), 403, "VOTER_MAPPING_MISSING"],
      ["no key", cast(student, 1, null), 400, "VALIDATION_ERROR"],
      ["a key that is not a UUID v4", cast(student, 1, "1"), 400, "VALIDATION_ERROR"],
      ["no candidate", api(student, "POST", "/voting/online/cast", { election_id: 1 }), 422, "VALIDATION_ERROR"],
      ["not JSON", api(student, "POST", "/voting/online/cast", "{"), 400, "VALIDATION_ERROR"],
      ["a missing election", cast(student, 1, key(), 999), 404, "ELECTION_NOT_FOUND"],
      ["an election that is not open", cast(student, 1, key(), 2), 400, "ELECTION_NOT_OPEN"],
      ["a candidate of another election", cast(student, 4), 404, "CANDIDATE_NOT_FOUND"],
      ["a draft candidate", cast(student, 3), 404, "CANDIDATE_NOT_FOUND"],
    ];
    for (const [what, call, status, c] of rows) expect([what, ...code(await call)]).toEqual([what, status, c]);
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 3");
    expect(code(await cast(lecturer, 1))).toEqual([403, "VOTER_NOT_ELIGIBLE"]);
    await query("UPDATE elections SET online_enabled = false WHERE id = 1");
    expect(code(await cast(student, 1))).toEqual([400, "CHANNEL_NOT_ALLOWED"]);
    await query("UPDATE elections SET online_enabled = true WHERE id = 1");
    await query("UPDATE candidates SET deleted_at = now() WHERE id = 2"); // what deleteCandidate writes: still PUBLISHED
    try {
      expect(code(await cast(student, 2))).toEqual([404, "CANDIDATE_NOT_FOUND"]);
    } finally {
      await query("UPDATE candidates SET deleted_at = NULL WHERE id = 2");
    }
    expect(await tally()).toEqual({});
    expect((await one("SELECT count(*) AS n FROM voter_status WHERE election_id = 1 AND has_voted")).n).toBe(0);
  });

  test("a cast that begins after the end is refused inside its transaction although the stored status is still open", async () => {
    const end = new Date(Date.now() + 60_000);
    await setEnd(end);
    const c = (voterId: number) => castOnline({ electionId: 1, voterId, candidateId: 1, keyHash: castKeyHash(1, voterId, key()) });
    await expect(withClock(end, () => c(1))).rejects.toMatchObject({ status: 400, code: "ELECTION_NOT_OPEN" });
    expect((await one("SELECT status::text AS s FROM elections WHERE id = 1")).s).toBe("VOTING_OPEN");
    expect(await tally()).toEqual({});
    await expect(withClock(new Date(end.getTime() - 1), () => c(1))).resolves.toMatchObject({ voted: true });
    // An admin's close counts at once, whatever the schedule says.
    await query("UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = 1");
    await expect(c(3)).rejects.toMatchObject({ code: "ELECTION_NOT_OPEN" });
    expect(await tally()).toEqual({ 1: 1 });
  });

  test.each(["DRAFT", "QUIET_PERIOD"])("the first cast at the scheduled start opens the election (%s); one before it is refused", async (status) => {
    const start = new Date(Date.now() + 60_000);
    await query("UPDATE elections SET status = $2::election_status, voting_start_at = $1 WHERE id = 1", [start, status]);
    const c = () => castOnline({ electionId: 1, voterId: 1, candidateId: 1, keyHash: castKeyHash(1, 1, key()) });
    await expect(withClock(new Date(start.getTime() - 1), c)).rejects.toMatchObject({ code: "ELECTION_NOT_OPEN" });
    expect((await one("SELECT status::text AS s FROM elections WHERE id = 1")).s).toBe(status);
    await expect(withClock(start, c)).resolves.toMatchObject({ voted: true });
    expect((await one("SELECT status::text AS s FROM elections WHERE id = 1")).s).toBe("VOTING_OPEN");
  });

  test("tps.rule.online-cast-cancels-open-checkin", async () => {
    const pending = await checkin(1, "PENDING");
    const approved = await checkin(3, "APPROVED");
    const stale = await checkin(6, "APPROVED", -1);
    const row = (id: number) => one("SELECT status::text AS status, cancelled_by, ended_at, xmin::text AS tx FROM tps_checkins WHERE id = $1", [id]);
    expect((await cast(student, 1)).status).toBe(200);
    expect((await cast(lecturer, 1)).status).toBe(200);
    expect((await cast(staff, 1)).status).toBe(200);
    for (const [id, voterId] of [[pending, 1], [approved, 3]]) {
      const c = await row(id);
      const v = await one("SELECT voted_at, xmin::text AS tx FROM voter_status WHERE election_id = 1 AND voter_id = $1", [voterId]);
      expect(c).toEqual({ status: "CANCELLED", cancelled_by: "ONLINE_CAST", ended_at: v.voted_at, tx: v.tx }); // one transaction
    }
    expect(await row(stale)).toMatchObject({ status: "EXPIRED", cancelled_by: null });

    // A refused cast leaves the check-in alone.
    await resetVotes();
    const kept = await checkin(1, "APPROVED");
    expect((await cast(student, 3)).status).toBe(404);
    expect(await row(kept)).toMatchObject({ status: "APPROVED", ended_at: null });

    // The station cast that follows an online vote is decided by the engine's first check (its endpoint is step 31).
    expect((await cast(student, 1)).status).toBe(200);
    const { withTx } = await import("@/server/db");
    const { lockElectionKeyShare, lockVoterStatus } = await import("@/server/locks");
    const { confirmationOfEarlierCast } = await import("@/server/voting/cast");
    await expect(
      withTx(async (tx) => {
        await lockElectionKeyShare(tx, 1);
        return confirmationOfEarlierCast((await lockVoterStatus(tx, 1, [1]))[0], castKeyHash(1, 1, key()));
      }),
    ).rejects.toMatchObject({ status: 409, code: "ALREADY_VOTED", details: { method: "ONLINE" } });
  });

  test("blacklisting a voter who voted changes no tally, and lifting it gives no second vote (BIW-5)", async () => {
    await cast(student, 2);
    await cast(lecturer, 1);
    const before = await tally();
    // What the blacklist of step 26 writes (docs/tps-flow.md T11).
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 1");
    await query("UPDATE user_accounts SET is_active = false WHERE voter_id = 1");
    expect(await tally()).toEqual(before);
    expect(code(await cast(student, 1))).toEqual([401, "SESSION_REVOKED"]);
    await query("UPDATE voter_status SET is_eligible = true WHERE election_id = 1 AND voter_id = 1");
    await query("UPDATE user_accounts SET is_active = true WHERE voter_id = 1");
    expect(code(await cast(student, 1))).toEqual([409, "ALREADY_VOTED"]);
    expect(await tally()).toEqual(before);
  });
});

describe("receipt", () => {
  test("time and method of the caller's own vote, before and after; nobody else's", async () => {
    expect((await api(student, "GET", "/voting/receipt")).body).toEqual({ data: { has_voted: false, method: null, voted_at: null, signed: false, pending: false } });
    const voted = await cast(student, 1);
    expect((await api(student, "GET", "/voting/receipt")).body).toEqual({ data: { has_voted: true, method: "ONLINE", voted_at: voted.body.data.voted_at, signed: false, pending: false } });
    expect((await api(lecturer, "GET", "/voting/receipt?election_id=1")).body.data.has_voted).toBe(false);
    expect((await api(staff, "GET", "/voting/receipt?election_id=6")).body.data).toMatchObject({ has_voted: true, method: "TPS" });
    expect(code(await api(null, "GET", "/voting/receipt"))).toEqual([401, "UNAUTHORIZED"]);
    expect(code(await api(admin, "GET", "/voting/receipt"))).toEqual([403, "VOTER_MAPPING_MISSING"]);
    expect(code(await api(student, "GET", "/voting/receipt?election_id=x"))).toEqual([400, "VALIDATION_ERROR"]);
  });

  test("signed: only once the caller's own signature is stored, and nothing else about it", async () => {
    const voted = await cast(student, 1);
    await cast(lecturer, 2);
    const receipt = async (cookie: string) => (await api(cookie, "GET", "/voting/receipt")).body;
    expect((await receipt(student)).data.signed).toBe(false);
    expect((await api(student, "POST", "/voting/online/signature", { election_id: 1, signature: pngUrl(png()) })).status).toBe(200);
    expect(await receipt(student)).toEqual({ data: { has_voted: true, method: "ONLINE", voted_at: voted.body.data.voted_at, signed: true, pending: false } });
    expect((await receipt(lecturer)).data.signed).toBe(false);
  });

  test("no endpoint, for any role, answers a ballot id, a vote id, the key or its hash, or the signature path", async () => {
    const k = key();
    const answers = [await cast(student, 2, k), await cast(student, 2, k), await cast(student, 1), await api(student, "POST", "/voting/online/signature", { election_id: 1, signature: pngUrl(png()) })];
    expect(answers[3].status).toBe(200);
    const v = await one("SELECT id::text AS id, token_hash FROM votes WHERE election_id = 1");
    const s = await one("SELECT cast_idempotency_key_hash AS h, digital_signature_path AS p FROM voter_status WHERE election_id = 1 AND voter_id = 1");
    const secrets = [v.id, v.token_hash, v.token_hash.slice(3), s.h, s.p, k];
    const ids: Record<string, string> = { electionID: "1", candidateID: "2", tpsID: "1", voterID: "1", userID: "3", slot: "primary", mediaID: "00000000-0000-0000-0000-000000000000" };
    const operator = await sessionCookie(A.TPS_OPERATOR.id);
    let read = 0;
    for (const r of discoverRoutes().filter((x) => x.template.startsWith("/api/v1/") && x.template !== "/api/v1/auth/refresh")) {
      const mod = (await import(r.file)) as { GET?: (q: Request, c: unknown) => Promise<Response> };
      if (!mod.GET) continue;
      for (const cookie of [student, operator, admin]) {
        const url = `http://localhost${r.template.replace(/\{(\w+)\}/g, (_m, n: string) => ids[n] ?? "1")}`;
        const res = await mod.GET(new Request(url, { headers: { cookie } }), { params: Promise.resolve(Object.fromEntries(r.params.map((p) => [p, ids[p] ?? "1"]))) });
        const text = await res.text();
        answers.push({ status: res.status, body: {}, text });
        read++;
      }
    }
    expect(read).toBeGreaterThan(60);
    for (const a of answers) for (const x of secrets) expect(a.text).not.toContain(x);
    for (const a of answers.slice(0, 4)) {
      expect(a.text).not.toMatch(/candidate|token|receipt|"code":"(?!ALREADY_VOTED)/i);
      expect(findPerCandidateCounts(a.body)).toEqual([]);
    }
  });

  test("the database stores no receipt: no such column, and the client's key is nowhere in it", async () => {
    const cols = (await query<{ c: string }>("SELECT table_name || '.' || column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND column_name ~ 'receipt|token'")).rows.map((r) => r.c).sort();
    expect(cols).toEqual(["user_sessions.previous_token_hash", "user_sessions.refresh_token_hash", "votes.token_hash"]);
    const k = key();
    await cast(student, 1, k);
    const tables = (await query<{ t: string }>("SELECT relname::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'")).rows;
    for (const { t } of tables) expect([t, (await one(`SELECT count(*) AS n FROM public."${t}" x WHERE strpos(x::text, $1) > 0`, [k])).n]).toEqual([t, 0]);
  });
});

describe("signature", () => {
  const sign = (cookie: string | null, signature: unknown, electionId = 1) => api(cookie, "POST", "/voting/online/signature", { election_id: electionId, signature });

  test("stored privately under a random name; unreadable without the service key", async () => {
    expect(code(await sign(student, pngUrl(png())))).toEqual([400, "VOTE_REQUIRED"]);
    await cast(student, 1);
    expect(await sign(student, pngUrl(png()))).toMatchObject({ status: 200, body: { data: { message: "Tanda tangan digital berhasil disimpan." } } });
    const { p } = await one("SELECT digital_signature_path AS p FROM voter_status WHERE election_id = 1 AND voter_id = 1");
    expect(p).toMatch(/^1\/[0-9a-f-]{36}\.png$/);
    const bucket = process.env.SUPABASE_SIGNATURE_BUCKET!;
    expect((await objects()).map((o) => o.path)).toEqual([`${bucket}/${p}`]);
    for (const route of ["object/public", "object/authenticated", "object"]) {
      const res = await fetch(`${stub.url}/storage/v1/${route}/${bucket}/${p}`);
      expect([route, res.ok]).toEqual([route, false]);
    }
    const { storage } = await import("@/server/storage");
    expect(Buffer.from((await storage().download("signatures", p))!.body).equals(png())).toBe(true);

    // The second one is refused and leaves no object behind.
    expect(code(await sign(student, pngUrl(png())))).toEqual([409, "SIGNATURE_EXISTS"]);
    expect(await objects()).toHaveLength(1);
  });

  test("50 KB is accepted, one byte more is refused; so is anything that is not a PNG of a sane size", async () => {
    await cast(student, 1);
    const huge = png();
    huge.writeUInt32BE(60_000, 16);
    const refused: [string, unknown, number, string][] = [
      ["50 KB + 1", pngUrl(png(50 * 1024 + 1)), 413, "SIGNATURE_TOO_LARGE"],
      ["a body beyond any signature", "A".repeat(400_000), 413, "PAYLOAD_TOO_LARGE"],
      ["a JPEG", `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64")}`, 422, "VALIDATION_ERROR"],
      ["text", "halo", 422, "VALIDATION_ERROR"],
      ["60000 pixels wide", pngUrl(huge), 422, "VALIDATION_ERROR"],
      ["nothing", " ", 422, "VALIDATION_ERROR"],
      ["a number", 5, 422, "VALIDATION_ERROR"],
    ];
    for (const [what, s, status, c] of refused) expect([what, ...code(await sign(student, s))]).toEqual([what, status, c]);
    expect(await objects()).toEqual([]);
    expect((await sign(student, pngUrl(png(50 * 1024)))).status).toBe(200);
    expect((await objects())[0].bytes).toBe(50 * 1024);
  });

  test("anonymous, without a voter, not enrolled, and after a station vote: refused", async () => {
    expect(code(await sign(null, pngUrl(png())))).toEqual([401, "UNAUTHORIZED"]);
    expect(code(await sign(admin, pngUrl(png())))).toEqual([403, "VOTER_MAPPING_MISSING"]);
    expect(code(await sign(student, pngUrl(png()), 2))).toEqual([403, "VOTER_NOT_ELIGIBLE"]);
    expect(code(await sign(staff, pngUrl(png()), 6))).toEqual([400, "CHANNEL_NOT_ALLOWED"]);
    expect(await objects()).toEqual([]);
  });

  test("two uploads at once keep one signature and one object", async () => {
    await cast(student, 1);
    const r = await Promise.all([1, 2, 3].map(() => sign(student, pngUrl(png()))));
    expect(r.map((x) => x.status).sort()).toEqual([200, 409, 409]);
    expect(await objects()).toHaveLength(1);
  });
});

describe("voter QR", () => {
  const qr = (cookie: string | null) => api(cookie, "GET", "/voters/me/tps/qr");
  const later = (seconds: number) => new Date(Date.now() + seconds * 1000);

  test("tps.rule.voter-qr-single-format", async () => {
    const r = await qr(student);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ election_id: 1, refresh_after_seconds: 90 });
    expect(r.body.data.payload).toMatch(/^PEMIRA\|V1\|1\|1\|\d+\|[A-Z2-7]{26}$/);
    expect(r.text).not.toContain((await one("SELECT secret FROM voter_tps_qr WHERE voter_id = 1")).secret);
    // What the dashboard shows is what the operator's scan accepts.
    await expect(verifyVoterQr(r.body.data.payload, 1)).resolves.toEqual({ voterId: 1 });
    // One row per voter, also when the first two requests come together.
    await query("DELETE FROM voter_tps_qr");
    const both = await Promise.all([qr(student), qr(student)]);
    for (const b of both) await expect(verifyVoterQr(b.body.data.payload, 1)).resolves.toEqual({ voterId: 1 });
  });

  test("tps.rule.voter-qr-lifetime-120s", async () => {
    const { payload, issued_at, expires_at } = (await qr(student)).body.data;
    const exp = new Date(expires_at);
    expect(exp.getTime() - new Date(issued_at).getTime()).toBeLessThanOrEqual(120_000);
    expect(exp.getTime() - new Date(issued_at).getTime()).toBeGreaterThan(119_000);
    await expect(withClock(new Date(exp.getTime() - 1), () => verifyVoterQr(payload, 1))).resolves.toEqual({ voterId: 1 });
    await expect(withClock(exp, () => verifyVoterQr(payload, 1))).rejects.toMatchObject({ status: 400, code: "QR_EXPIRED" });
    await expect(withClock(new Date(exp.getTime() - 125_000), () => verifyVoterQr(payload, 1))).rejects.toMatchObject({ code: "QR_INVALID" });
  });

  test("tps.rule.voter-qr-rotation", async () => {
    const first = (await qr(student)).body.data.payload;
    const { issueVoterQr } = await import("@/server/voting/voter-qr");
    const second = (await withClock(later(90), () => issueVoterQr(1))).payload;
    expect(second).not.toBe(first);
    await expect(verifyVoterQr(first, 1)).resolves.toEqual({ voterId: 1 }); // a routine refresh kills nothing
    const other = (await qr(lecturer)).body.data.payload;
    expect((await api(student, "POST", "/voters/me/tps/qr/rotate")).status).toBe(200);
    await expect(verifyVoterQr(first, 1)).rejects.toMatchObject({ code: "QR_INVALID" });
    await expect(withClock(later(90), () => verifyVoterQr(second, 1))).rejects.toMatchObject({ code: "QR_INVALID" });
    await expect(verifyVoterQr(other, 1)).resolves.toEqual({ voterId: 3 });
    await expect(verifyVoterQr((await qr(student)).body.data.payload, 1)).resolves.toEqual({ voterId: 1 });
  });

  test("another voter, election, kind or format is refused", async () => {
    const { payload } = (await qr(student)).body.data;
    const p = payload.split("|");
    const bad = [
      [p[0], p[1], p[2], "3", p[4], p[5]].join("|"),
      [p[0], p[1], p[2], p[3], String(Number(p[4]) + 1), p[5]].join("|"),
      payload.slice(0, -1) + (payload.endsWith("A") ? "B" : "A"),
      buildVoterQr(1, 1, "x".repeat(43), Number(p[4])),
      "vqr_12ab34cd_1_1",
      "E:1|V:1|T:1",
      "",
    ];
    for (const b of bad) await expect(verifyVoterQr(b, 1), b).rejects.toMatchObject({ status: 400, code: "QR_INVALID" });
    await expect(verifyVoterQr(payload, 6)).rejects.toMatchObject({ code: "QR_INVALID" });
    await expect(verifyVoterQr("PEMIRA|S1|TPS-01|ABCDEFGHIJKLMNOPQRSTUVWXYZ", 1)).rejects.toMatchObject({ code: "QR_WRONG_KIND" });
  });

  test("issue and rotate are refused without a session or a voter, off the roll, before, after, and once voted", async () => {
    const both = async (cookie: string | null) => [code(await qr(cookie)), code(await api(cookie, "POST", "/voters/me/tps/qr/rotate"))];
    const twice = (status: number, c: string) => [[status, c], [status, c]];
    expect(await both(null)).toEqual(twice(401, "UNAUTHORIZED"));
    expect(await both(admin)).toEqual(twice(403, "FORBIDDEN"));
    await query("UPDATE elections SET tps_enabled = false WHERE id = 1");
    expect(await both(student)).toEqual(twice(409, "TPS_NOT_ENABLED"));
    await query("UPDATE elections SET status = 'QUIET_PERIOD', voting_start_at = now() + interval '1 day' WHERE id = 1");
    expect(await both(student)).toEqual(twice(409, "VOTING_NOT_OPEN"));
    await query("UPDATE elections SET status = 'VOTING_CLOSED', voting_start_at = now() - interval '1 day' WHERE id = 1");
    expect(await both(student)).toEqual(twice(409, "VOTING_CLOSED"));
    await resetVotes();
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 3");
    expect(await both(lecturer)).toEqual(twice(403, "NOT_ELIGIBLE"));
    await cast(student, 1);
    expect(await both(student)).toEqual(twice(409, "ALREADY_VOTED"));
    expect((await one("SELECT count(*) AS n FROM voter_tps_qr")).n).toBe(0);
  });
});

describe("logs and audit rows", () => {
  test("neither pairs a voter with a candidate, a server error included", async () => {
    await query("DELETE FROM admin_audit_log");
    const lines: string[] = [];
    const { inspect } = await import("node:util");
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map((x) => inspect(x, { depth: 6 })).join(" "))));
    // A trigger that breaks the ballot's own CHECK, so PostgreSQL reports the failing row, candidate included.
    await query("CREATE FUNCTION public.test_break_vote() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.cast_at := NEW.cast_at + interval '1 second'; RETURN NEW; END $$");
    try {
      expect((await cast(student, 2)).status).toBe(200);
      expect((await cast(student, 1)).status).toBe(409);
      expect((await cast(lecturer, 4)).status).toBe(404);
      await query("CREATE TRIGGER test_break_vote BEFORE INSERT ON votes FOR EACH ROW EXECUTE FUNCTION public.test_break_vote()");
      const failed = await cast(lecturer, 2);
      expect(code(failed)).toEqual([500, "INTERNAL_ERROR"]);
      expect(failed.text).not.toMatch(/candidate|bl_|votes/);
    } finally {
      await query("DROP TRIGGER IF EXISTS test_break_vote ON votes");
      await query("DROP FUNCTION public.test_break_vote()");
      spies.forEach((s) => s.mockRestore());
    }
    const log = lines.join("\n");
    expect(log).toMatch(/SQLSTATE 23514 \(chk_votes_cast_at_jakarta_midnight\)/); // the error was logged, without its row
    expect(log).not.toMatch(/candidate|kandidat|bl_[0-9a-f]|Failing row/i);
    const audit = (await query("SELECT action, entity_type, entity_id, metadata FROM admin_audit_log ORDER BY id")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "voting.online_cast.server_error", entity_type: "request", metadata: { status: 500, method: "POST", path: "/api/v1/voting/online/cast" } });
    expect(JSON.stringify(audit)).not.toMatch(/candidate|voter|nim/i);
    expect(total(await tally())).toBe(1); // the failed cast wrote neither side
    expect((await one("SELECT has_voted FROM voter_status WHERE election_id = 1 AND voter_id = 3")).has_voted).toBe(false);
  });
});
