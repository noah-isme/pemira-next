/**
 * The account of the page (register DEV-S8): the tabs of a browser share their cookies, so a page can still show the
 * account of someone whose session was replaced in another tab. A request of such a page is refused before anything
 * is locked or written. Every handler is discovered, so one added later is held to it without editing the test.
 */
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
import pg from "pg";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ACCOUNT_HEADER, ACCOUNT_MISMATCH } from "@/config/access";
import { TARGET_SEED } from "../../contract/seed/target";
import { discoverRoutes, METHODS } from "../sweep/registry";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api, cast, checkin, key, ORIGIN, pngUrl, png, resetVotes, tally } from "../support/voting";

const { query } = await import("@/server/db");
const A = TARGET_SEED.accounts;
const READS = new Set<string>(["GET", "HEAD", "OPTIONS"]);
/**
 * Writes without a session check: they decide who is signed in, or end whatever session there is. The preview checks look
 * at no session at all: a bearer secret, on a preview deployment only (plan step 18).
 */
const NO_SESSION = new Set(["/api/preview/checks", "/api/v1/auth/login", "/api/v1/auth/refresh", "/api/v1/auth/logout", "/api/v1/auth/set-password"]);

/** The statements sent to the database while `run` goes on. */
async function statements(run: () => Promise<unknown>): Promise<string[]> {
  const spy = vi.spyOn(pg.Client.prototype, "query");
  try {
    await run();
    return spy.mock.calls.map(([q]) => (typeof q === "string" ? q : ((q as { text?: string }).text ?? "?")).trim());
  } finally {
    spy.mockRestore();
  }
}
const urlOf = (r: { template: string; params: string[] }) => `http://localhost${r.params.reduce((t, p) => t.replace(`{${p}}`, "1"), r.template)}`;

let cookies: Record<"STUDENT" | "LECTURER" | "TPS_OPERATOR" | "ADMIN", string>;
beforeAll(async () => {
  await loadTargetSeed();
  cookies = {
    STUDENT: await sessionCookie(A.STUDENT.id),
    LECTURER: await sessionCookie(A.LECTURER.id),
    TPS_OPERATOR: await sessionCookie(A.TPS_OPERATOR.id),
    ADMIN: await sessionCookie(A.ADMIN.id),
  };
});
beforeEach(async () => {
  await resetVotes();
  await query("DELETE FROM auth_throttle");
});
afterEach(() => vi.restoreAllMocks());

describe(`the account of the page on ${testDb().engine}`, () => {
  test("every write refuses a missing and a foreign account after reading the session, and does nothing else", async () => {
    const swept: string[] = [];
    const wrong: unknown[] = [];
    for (const r of discoverRoutes()) {
      if (r.catchAll || NO_SESSION.has(r.template)) continue;
      const mod = (await import(r.file)) as Record<string, unknown>;
      for (const method of METHODS) {
        if (!mod[method] || READS.has(method)) continue;
        swept.push(`${method} ${r.template}`);
        for (const [role, cookie] of Object.entries(cookies)) {
          for (const expected of ["", "999"]) {
            let answer: unknown[] = [];
            const sql = await statements(async () => {
              const res = await dispatch(urlOf(r), { method, headers: { cookie, origin: ORIGIN, [ACCOUNT_HEADER]: expected } });
              answer = [res.status, ((await res.json()) as { code: string }).code];
            });
            if (answer[0] !== 409 || answer[1] !== ACCOUNT_MISMATCH || sql.length !== 1 || !/^SELECT/i.test(sql[0]) || /\bFOR\b/.test(sql[0])) {
              wrong.push({ route: `${method} ${r.template}`, role, expected, answer, sql });
            }
          }
        }
      }
    }
    expect(wrong).toEqual([]);
    for (const w of [
      "POST /api/v1/voting/online/cast",
      "POST /api/v1/voting/tps/cast",
      "POST /api/v1/voting/online/signature",
      "POST /api/v1/tps/checkin/scan",
      "POST /api/v1/tps/checkin/cancel",
      "PUT /api/v1/voters/me/voting-method",
    ]) {
      expect(swept).toContain(w);
    }
    expect(swept.length).toBeGreaterThan(40);
  });

  test("a ballot of voter 1's page with voter 3's cookies is recorded for nobody, online and at a station", async () => {
    await checkin(3, "APPROVED");
    const page = { [ACCOUNT_HEADER]: String(A.STUDENT.id) };
    const send = (path: string, body: object) => api(cookies.LECTURER, "POST", path, body, { "idempotency-key": key(), ...page });
    for (const r of [await send("/voting/online/cast", { election_id: 1, candidate_id: 2 }), await send("/voting/tps/cast", { candidate_id: 2 })]) {
      expect([r.status, r.body.code]).toEqual([409, ACCOUNT_MISMATCH]);
      expect(r.text).not.toMatch(/\b[35]\b/); // names neither account
    }
    expect(await tally()).toEqual({});
    expect((await query("SELECT voter_id FROM voter_status WHERE election_id = 1 AND has_voted")).rows).toEqual([]);
    expect((await query("SELECT status::text AS s FROM tps_checkins")).rows).toEqual([{ s: "APPROVED" }]);
    // The same voter from their own page.
    expect((await cast(cookies.LECTURER, 2)).status).toBe(200);
    expect(await tally()).toEqual({ 2: 1 });
  });

  test("the header only confirms: it cannot name the voter, and a signature needs it too", async () => {
    expect((await cast(cookies.STUDENT, 1)).status).toBe(200);
    expect((await query("SELECT voter_id FROM voter_status WHERE election_id = 1 AND has_voted")).rows).toEqual([{ voter_id: 1 }]);
    const sign = await api(cookies.STUDENT, "POST", "/voting/online/signature", { election_id: 1, signature: pngUrl(png()) }, { [ACCOUNT_HEADER]: String(A.LECTURER.id) });
    expect([sign.status, sign.body.code]).toEqual([409, ACCOUNT_MISMATCH]);
  });

  test("a read may leave it out, but is refused for another account's page; without a session it stays a 401", async () => {
    const read = (cookie: string, expected: string) => api(cookie, "GET", "/voting/receipt?election_id=1", undefined, { [ACCOUNT_HEADER]: expected });
    expect((await read(cookies.STUDENT, "")).status).toBe(200);
    expect((await read(cookies.STUDENT, String(A.STUDENT.id))).status).toBe(200);
    const foreign = await read(cookies.STUDENT, String(A.LECTURER.id));
    expect([foreign.status, foreign.body.code]).toEqual([409, ACCOUNT_MISMATCH]);
    expect((await api(null, "POST", "/voting/online/cast", {}, { [ACCOUNT_HEADER]: "3" })).status).toBe(401);
  });

  test("neither the refusal nor a cast writes the account to the log", async () => {
    const lines: string[] = [];
    for (const m of ["log", "info", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void lines.push(JSON.stringify(a)));
    await api(cookies.LECTURER, "POST", "/voting/online/cast", { election_id: 1, candidate_id: 2 }, { "idempotency-key": key(), [ACCOUNT_HEADER]: "987654" });
    await cast(cookies.LECTURER, 2);
    expect(lines.join("\n")).not.toMatch(/987654|expected-account|candidate_id/i);
  });
});
