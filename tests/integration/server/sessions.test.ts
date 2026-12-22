/**
 * Sessions on cookies (plan step 15): the session service through its Route Handlers, on PGlite and Docker.
 * The cases that need parallel connections run on Docker only (PGlite has one backend).
 */
process.env.DB_POOL_MAX = "10";
// Sign-ins here are many and from few addresses; the throttle has its own suite.
Object.assign(process.env, { AUTH_PAIR_LIMIT: "500", AUTH_IDENTIFIER_LIMIT: "1000", AUTH_IP_LIMIT_PER_MINUTE: "1000", AUTH_HASH_CAP_PER_MINUTE: "2000" });

import { createHash } from "node:crypto";
import type { Client } from "pg";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { parseSetCookies } from "../../contract/lib/transport";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const { withClock } = await import("@/server/clock");
const { query } = await import("@/server/db");
const { hashPassword, scryptComputations } = await import("@/server/auth/password");
const { REFRESH_GRACE_MS } = await import("@/server/auth/session");

const onDocker = testDb().engine === "docker";
const A = TARGET_SEED.accounts;
const BASE = "http://localhost/api/v1/auth";
const ORIGIN = "http://localhost";
const HOUR = 3_600_000;
const T0 = new Date("2026-12-22T03:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

type Jar = Map<string, string>;
const cookieHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
type Answer = { status: number; body: Record<string, unknown> | null; text: string; set: string[]; jar: Jar; location: string | null };

/** One request at a fixed instant; `jar` is not changed (each test decides which cookies a client holds). */
async function call(when: Date, method: string, path: string, opts: { jar?: Jar; json?: unknown; origin?: string | null } = {}): Promise<Answer> {
  const headers = new Headers();
  if (opts.jar?.size) headers.set("cookie", cookieHeader(opts.jar));
  if (opts.json !== undefined) headers.set("content-type", "application/json");
  if (method !== "GET" && opts.origin !== null) headers.set("origin", opts.origin ?? ORIGIN);
  const res = await withClock(when, () =>
    dispatch(`${BASE}${path}`, { method, headers, body: opts.json === undefined ? undefined : JSON.stringify(opts.json) }),
  );
  const text = await res.text();
  const set = res.headers.getSetCookie();
  return { status: res.status, body: text ? JSON.parse(text) : null, text, set, jar: parseSetCookies(set), location: res.headers.get("location") };
}
const login = (when: Date, username: string, password: unknown = FIXTURE_PASSWORD) => call(when, "POST", "/login", { json: { username, password } });
async function signedIn(when: Date, username: string): Promise<Jar> {
  const r = await login(when, username);
  expect(r.status).toBe(200);
  return r.jar;
}
const refresh = (when: Date, jar: Jar) => call(when, "POST", "/refresh", { jar });
const me = async (when: Date, jar: Jar) => {
  const r = await call(when, "GET", "/me", { jar });
  return r.status === 200 ? 200 : `${r.status} ${r.body?.code}`;
};
const refused = (r: Answer) => {
  expect({ status: r.status, code: r.body?.code }).toEqual({ status: 401, code: "INVALID_REFRESH_TOKEN" });
  // both cookies are cleared
  expect(r.set).toHaveLength(2);
  for (const c of r.set) expect(c).toMatch(/^pemira_(access|refresh)=; .*Max-Age=0/);
};

type Row = { id: number; refresh_token_hash: string; previous_token_hash: string | null; expires_at: Date; revoked_at: Date | null };
const sessionsOf = async (accountId: number) =>
  (await query<Row>(`SELECT id, refresh_token_hash, previous_token_hash, expires_at, revoked_at FROM public.user_sessions WHERE user_id = $1 ORDER BY id`, [accountId])).rows;
const live = async (accountId: number) => (await sessionsOf(accountId)).filter((s) => !s.revoked_at).map((s) => s.id);
const sidOf = (jar: Jar) => Number(jar.get("pemira_refresh")!.split(".")[0]);
const setLimit = (electionId: number, max: number | null) =>
  query(`UPDATE public.elections SET online_max_sessions_per_voter = $2 WHERE id = $1`, [electionId, max]);

beforeAll(async () => {
  await loadTargetSeed(T0);
});
beforeEach(async () => {
  await query(`DELETE FROM public.user_sessions`);
  await query(`DELETE FROM public.auth_throttle`);
});

describe("sign-in", () => {
  test("cookies are HttpOnly, Secure, SameSite=Lax; browser-session for a voter, 7 days for staff; no token in the body", async () => {
    const voter = await login(T0, A.STUDENT.username);
    const admin = await login(T0, A.ADMIN.username);
    for (const r of [voter, admin]) {
      expect(r.set.map((c) => c.split("=")[0])).toEqual(["pemira_access", "pemira_refresh"]);
      for (const c of r.set) expect(c).toMatch(/; Path=\/; HttpOnly; Secure; SameSite=Lax/);
      expect(Object.keys(r.body!).sort()).toEqual(["expires_in", "user"]);
      expect(r.body!.expires_in).toBe(900);
      for (const v of r.jar.values()) for (const part of v.split(".").filter((p) => p.length > 20)) expect(r.text).not.toContain(part);
    }
    for (const c of voter.set) expect(c).not.toMatch(/Max-Age|Expires/i);
    for (const c of admin.set) expect(c).toMatch(/; Max-Age=604800$/);
    expect((await sessionsOf(A.STUDENT.id))[0].expires_at).toEqual(at(24 * HOUR));
    expect((await sessionsOf(A.ADMIN.id))[0].expires_at).toEqual(at(7 * 24 * HOUR));
  });

  test("the database holds only a SHA-256 digest of the refresh token; the sign-in is counted", async () => {
    const before = (await query<{ n: number }>(`SELECT login_count AS n FROM public.user_accounts WHERE id = $1`, [A.STAFF.id])).rows[0].n;
    const jar = await signedIn(T0, A.STAFF.username);
    const token = jar.get("pemira_refresh")!;
    const [row] = await sessionsOf(A.STAFF.id);
    expect(row.refresh_token_hash).toBe(createHash("sha256").update(token).digest("hex"));
    const after = (await query<{ n: number; t: Date }>(`SELECT login_count AS n, last_login_at AS t FROM public.user_accounts WHERE id = $1`, [A.STAFF.id])).rows[0];
    expect(after).toEqual({ n: before + 1, t: T0 });
  });

  test("an account without a password cannot sign in whatever is sent, and nothing is hashed", async () => {
    await query(`INSERT INTO public.user_accounts (id, username, full_name, role, voter_id, password_hash) VALUES (900, '2000000005', 'Mahasiswa Contoh Lima', 'STUDENT', 5, NULL)`);
    try {
      const hashes = scryptComputations();
      for (const p of [FIXTURE_PASSWORD, "null", "NULL", "undefined", " ", "2000000005", "$scrypt$ln=15,r=8,p=1$", "x".repeat(1024)]) {
        const r = await login(T0, "2000000005", p);
        expect({ p, status: r.status, code: r.body?.code, set: r.set }).toEqual({ p, status: 401, code: "INVALID_CREDENTIALS", set: [] });
      }
      for (const p of ["", null, undefined]) expect((await login(T0, "2000000005", p === undefined ? null : p)).status).toBe(422);
      for (const p of [0, true, {}, ["x"]]) expect((await login(T0, "2000000005", p)).status).toBe(400);
      expect(scryptComputations()).toBe(hashes);
      // An empty stored hash is no password either.
      await query(`UPDATE public.user_accounts SET password_hash = '' WHERE id = 900`);
      expect((await login(T0, "2000000005", "x")).status).toBe(401);
      expect(scryptComputations()).toBe(hashes);
      expect(await sessionsOf(900)).toEqual([]);
    } finally {
      await query(`DELETE FROM public.user_accounts WHERE id = 900`);
    }
  });

  test("malformed input is a 4xx, never a 500", async () => {
    const raw = async (body: string) =>
      (await dispatch(`${BASE}/login`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body })).status;
    expect(await raw("")).toBe(400);
    expect(await raw("{")).toBe(400);
    expect(await raw("[]")).toBe(400);
    expect(await raw("null")).toBe(422);
    expect((await login(T0, "a\u0000b", "x")).status).toBe(422);
    expect((await login(T0, "a".repeat(5000), "x")).status).toBe(422);
    expect((await login(T0, A.STUDENT.username, "x".repeat(1025))).status).toBe(422);
  });

  test("an inactive account is 403 USER_INACTIVE (Go)", async () => {
    await query(`UPDATE public.user_accounts SET is_active = false WHERE id = $1`, [A.STAFF.id]);
    try {
      const r = await login(T0, A.STAFF.username);
      expect({ status: r.status, code: r.body?.code, set: r.set }).toEqual({ status: 403, code: "USER_INACTIVE", set: [] });
    } finally {
      await query(`UPDATE public.user_accounts SET is_active = true WHERE id = $1`, [A.STAFF.id]);
    }
  });

  test("a hash with other parameters is replaced after a successful sign-in", async () => {
    const read = async () => (await query<{ h: string }>(`SELECT password_hash AS h FROM public.user_accounts WHERE id = $1`, [A.LECTURER.id])).rows[0].h;
    const original = await read();
    await query(`UPDATE public.user_accounts SET password_hash = $2 WHERE id = $1`, [A.LECTURER.id, await hashPassword(FIXTURE_PASSWORD, { ln: 12, r: 8, p: 1 })]);
    try {
      await signedIn(T0, A.LECTURER.username);
      expect(await read()).toMatch(/^\$scrypt\$ln=15,r=8,p=1\$/);
      await signedIn(T0, A.LECTURER.username);
    } finally {
      await query(`UPDATE public.user_accounts SET password_hash = $2 WHERE id = $1`, [A.LECTURER.id, original]);
    }
  });
});

describe("refresh", () => {
  test("rotates: new tokens, same session, new expiry; the old access token's session check still passes", async () => {
    const first = await signedIn(T0, A.STUDENT.username);
    const r = await refresh(at(HOUR), first);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ expires_in: 900 });
    expect(r.jar.get("pemira_refresh")).not.toBe(first.get("pemira_refresh"));
    expect(r.jar.get("pemira_access")).not.toBe(first.get("pemira_access"));
    expect(sidOf(r.jar)).toBe(sidOf(first));
    const [row] = await sessionsOf(A.STUDENT.id);
    expect(row.expires_at).toEqual(at(25 * HOUR));
    expect(await me(at(HOUR), first)).toBe("401 TOKEN_EXPIRED");
    expect(await me(at(HOUR), r.jar)).toBe(200);
  });

  test("inside the grace window the replaced token gets the same successor; its last instant counts", async () => {
    const first = await signedIn(T0, A.STUDENT.username);
    const a = await refresh(at(HOUR), first);
    const b = await refresh(at(HOUR + REFRESH_GRACE_MS), first);
    expect(REFRESH_GRACE_MS).toBe(10_000);
    expect(b.status).toBe(200);
    expect(b.jar.get("pemira_refresh")).toBe(a.jar.get("pemira_refresh"));
    expect(await live(A.STUDENT.id)).toHaveLength(1);
    // The new token used again inside the window is kept, so a third tab with the replaced one still gets it.
    const c = await refresh(at(HOUR + 3000), a.jar);
    expect(c.jar.get("pemira_refresh")).toBe(a.jar.get("pemira_refresh"));
    expect((await refresh(at(HOUR + 4000), first)).status).toBe(200);
    // ...and rotates after it.
    const d = await refresh(at(2 * HOUR), a.jar);
    expect(d.jar.get("pemira_refresh")).not.toBe(a.jar.get("pemira_refresh"));
  });

  test("the old token after the window is a replay: every session of the account ends, other accounts keep theirs, one audit row", async () => {
    await query(`DELETE FROM public.admin_audit_log WHERE action = 'auth.refresh.replay'`);
    const first = await signedIn(T0, A.STUDENT.username);
    const otherDevice = await signedIn(T0, A.STUDENT.username);
    const admin = await signedIn(T0, A.ADMIN.username);
    const rotated = await refresh(at(60_000), first);
    expect(await me(at(60_000), rotated.jar)).toBe(200);
    const late = at(60_000 + REFRESH_GRACE_MS + 1);
    refused(await refresh(late, first));
    expect(await live(A.STUDENT.id)).toEqual([]);
    expect(await me(late, rotated.jar)).toBe("401 SESSION_REVOKED");
    expect(await me(late, otherDevice)).toBe("401 SESSION_REVOKED");
    refused(await refresh(late, rotated.jar));
    refused(await refresh(late, otherDevice));
    expect(await me(late, admin)).toBe(200);
    const audit = (await query(`SELECT entity_type, entity_id, metadata FROM public.admin_audit_log WHERE action = 'auth.refresh.replay'`)).rows;
    expect(audit).toEqual([{ entity_type: "account", entity_id: String(A.STUDENT.id), metadata: { session_id: sidOf(first), sessions_revoked: 2 } }]);
  });

  test("a token replaced several rotations ago is recognised as a replay too", async () => {
    const t = await signedIn(T0, A.STUDENT.username);
    const t1 = await refresh(at(HOUR), t);
    const t2 = await refresh(at(2 * HOUR), t1.jar);
    expect((await refresh(at(3 * HOUR), t2.jar)).status).toBe(200);
    refused(await refresh(at(3 * HOUR + 1000), t)); // inside the window of the last rotation, but not its token
    expect(await live(A.STUDENT.id)).toEqual([]);
  });

  test("a made-up token is refused and revokes nothing", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const [sid, secret, tag] = jar.get("pemira_refresh")!.split(".");
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const t of [`${sid}.${flip(secret)}.${tag}`, `${sid}.${secret}.${flip(tag)}`, `${Number(sid) + 1}.${secret}.${tag}`, `${sid}.${secret}`, "x", "9".repeat(400), `0${sid}.${secret}.${tag}`]) {
      refused(await refresh(at(1000), new Map([["pemira_refresh", t]])));
    }
    refused(await refresh(at(1000), new Map()));
    expect(await live(A.STUDENT.id)).toHaveLength(1);
    expect((await refresh(at(1000), jar)).status).toBe(200);
  });

  test("expiry: 24 hours for a voter, 7 days for staff, counted from the last rotation; an expired session is not a replay", async () => {
    const voter = await signedIn(T0, A.STUDENT.username);
    const admin = await signedIn(T0, A.ADMIN.username);
    refused(await refresh(at(24 * HOUR), voter));
    expect(await live(A.STUDENT.id)).toHaveLength(1);
    const kept = await refresh(at(7 * 24 * HOUR - 1), admin);
    expect(kept.status).toBe(200);
    refused(await refresh(at(14 * 24 * HOUR - 1), kept.jar));
    const again = await signedIn(T0, A.STUDENT.username);
    expect((await refresh(at(24 * HOUR - 1), again)).status).toBe(200);
  });

  test("a deactivated account cannot refresh", async () => {
    const jar = await signedIn(T0, A.STAFF.username);
    await query(`UPDATE public.user_accounts SET is_active = false WHERE id = $1`, [A.STAFF.id]);
    try {
      const r = await refresh(at(1000), jar);
      expect({ status: r.status, code: r.body?.code, jar: [...r.jar] }).toEqual({ status: 403, code: "USER_INACTIVE", jar: [] });
    } finally {
      await query(`UPDATE public.user_accounts SET is_active = true WHERE id = $1`, [A.STAFF.id]);
    }
  });
});

describe("GET refresh for page requests", () => {
  test("rotates and redirects to the path it was given", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const r = await call(at(HOUR), "GET", `/refresh?next=${encodeURIComponent("/dashboard?tab=2")}`, { jar });
    expect({ status: r.status, location: r.location }).toEqual({ status: 303, location: "/dashboard?tab=2" });
    expect(await me(at(HOUR), r.jar)).toBe(200);
    expect((await call(at(HOUR), "GET", "/refresh", { jar })).location).toBe("/");
  });

  test("refuses a target that is not a same-origin path, without rotating", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const before = await sessionsOf(A.STUDENT.id);
    for (const next of ["https://evil.example/", "//evil.example", "/\\evil.example", "/\t/evil.example", "/.//evil.example", "javascript:alert(1)", "dashboard", "", "http://localhost/dashboard", "/api/v1/auth/refresh"]) {
      const r = await call(at(HOUR), "GET", `/refresh?next=${encodeURIComponent(next)}`, { jar });
      expect({ next, status: r.status, code: r.body?.code, location: r.location, set: r.set }).toEqual({ next, status: 400, code: "INVALID_REDIRECT", location: null, set: [] });
    }
    expect(await sessionsOf(A.STUDENT.id)).toEqual(before);
  });

  test("without a usable session: cookies cleared, redirect to the sign-in page of that area", async () => {
    for (const [next, page] of [["/dashboard", "/login"], ["/admin/dpt", "/admin/login"], ["/tps-panel", "/admin/login"], ["/administrasi", "/login"]]) {
      const r = await call(T0, "GET", `/refresh?next=${encodeURIComponent(next)}`, { jar: new Map([["pemira_refresh", "x"]]) });
      expect({ status: r.status, location: r.location, jar: [...r.jar], cleared: r.set.length }).toEqual({ status: 303, location: page, jar: [], cleared: 2 });
    }
  });
});

describe("logout", () => {
  test("revokes the presented session only and clears the cookies; the old tokens stop working at once", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const other = await signedIn(T0, A.STUDENT.username);
    const r = await call(at(1000), "POST", "/logout", { jar });
    expect(r.status).toBe(200);
    expect(r.set).toHaveLength(2);
    expect([...r.jar]).toEqual([]);
    expect(await me(at(1000), jar)).toBe("401 SESSION_REVOKED");
    refused(await refresh(at(1000), jar));
    // A stale tab after a logout is not a theft: the other session lives on.
    expect(await me(at(1000), other)).toBe(200);
    expect((await call(at(2000), "POST", "/logout", { jar })).status).toBe(200);
  });

  test("works with an expired access token, by the refresh cookie", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    expect((await call(at(HOUR), "POST", "/logout", { jar })).status).toBe(200);
    expect(await live(A.STUDENT.id)).toEqual([]);
  });

  test("without cookies: 401", async () => {
    expect((await call(T0, "POST", "/logout")).status).toBe(401);
  });
});

describe("session limit (online_max_sessions_per_voter)", () => {
  test("a sign-in beyond the limit revokes the oldest session; staff are not limited", async () => {
    await setLimit(1, 2);
    try {
      const [a, b, c] = [await signedIn(T0, A.STUDENT.username), await signedIn(at(1), A.STUDENT.username), await signedIn(at(2), A.STUDENT.username)];
      expect(await live(A.STUDENT.id)).toEqual([sidOf(b), sidOf(c)]);
      expect(await me(at(3), a)).toBe("401 SESSION_REVOKED");
      expect(await me(at(3), b)).toBe(200);
      expect(await me(at(3), c)).toBe(200);
      for (let i = 0; i < 3; i++) await signedIn(at(i), A.ADMIN.username);
      expect(await live(A.ADMIN.id)).toHaveLength(3);
    } finally {
      await setLimit(1, null);
    }
  });

  test("an expired session does not take a place; the limit of an election that has ended does not apply", async () => {
    await setLimit(1, 2);
    await setLimit(6, 1); // the student is enrolled there too; its voting ended
    try {
      await signedIn(T0, A.STUDENT.username);
      const b = await signedIn(at(23 * HOUR), A.STUDENT.username);
      const c = await signedIn(at(25 * HOUR), A.STUDENT.username);
      expect(await live(A.STUDENT.id)).toEqual([sidOf(b), sidOf(c)]);
    } finally {
      await setLimit(1, null);
      await setLimit(6, null);
    }
  });

  test("no limit set: sessions accumulate", async () => {
    for (let i = 0; i < 4; i++) await signedIn(at(i), A.STUDENT.username);
    expect(await live(A.STUDENT.id)).toHaveLength(4);
  });
});

describe("cross-origin requests", () => {
  test("a POST with valid cookies from another origin, or without an Origin, is refused and changes nothing", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const before = await sessionsOf(A.STUDENT.id);
    for (const origin of ["https://evil.example", "null", null]) {
      for (const path of ["/logout", "/refresh"]) {
        const r = await call(at(HOUR), "POST", path, { jar, origin });
        expect({ status: r.status, code: r.body?.code, set: r.set }).toEqual({ status: 403, code: "ORIGIN_NOT_ALLOWED", set: [] });
      }
      const r = await call(T0, "POST", "/login", { origin, json: { username: A.STUDENT.username, password: FIXTURE_PASSWORD } });
      expect({ status: r.status, set: r.set }).toEqual({ status: 403, set: [] });
    }
    expect(await sessionsOf(A.STUDENT.id)).toEqual(before);
  });
});

describe.skipIf(!onDocker)("Docker only: parallel connections", () => {
  /**
   * Start `fns` while another connection holds the account's row lock, wait until all of them queue behind it,
   * run `change` on that connection, commit, and return their results. The lock is held by a client of its own:
   * inside `withTx` the requests would inherit its transaction context.
   */
  async function behindAccountLock<T>(accountId: number, fns: (() => Promise<T>)[], change: (c: Client) => Promise<unknown> = async () => {}): Promise<T[]> {
    const c = await connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT 1 FROM public.user_accounts WHERE id = $1 FOR UPDATE", [accountId]);
      const running = Promise.all(fns.map((f) => f()));
      running.catch(() => {});
      const deadline = Date.now() + 20_000;
      for (;;) {
        // Inside a transaction pg_stat_activity is frozen at its first read: later pool connections need a fresh one.
        await c.query("SELECT pg_stat_clear_snapshot()");
        const { rows } = await c.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname = current_database())");
        if (rows[0].n >= fns.length) break;
        if (Date.now() > deadline) throw new Error(`only ${rows[0].n} of ${fns.length} requests reached the lock`);
        await new Promise((r) => setTimeout(r, 10));
      }
      await change(c);
      await c.query("COMMIT");
      return await running;
    } finally {
      await c.end();
    }
  }

  test("two simultaneous refreshes with one token both succeed and end with the same new token", async () => {
    const jar = await signedIn(T0, A.STUDENT.username);
    const [a, b] = await behindAccountLock(A.STUDENT.id, [() => refresh(at(HOUR), jar), () => refresh(at(HOUR + 5), jar)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.jar.get("pemira_refresh")).toBe(b.jar.get("pemira_refresh"));
    expect(a.jar.get("pemira_refresh")).not.toBe(jar.get("pemira_refresh"));
    const [row, ...rest] = await sessionsOf(A.STUDENT.id);
    expect(rest).toEqual([]);
    expect(row.previous_token_hash).toBe(createHash("sha256").update(jar.get("pemira_refresh")!).digest("hex"));
    // Whichever response the browser kept, it goes on working.
    expect((await refresh(at(2 * HOUR), a.jar)).status).toBe(200);
  });

  test("parallel sign-ins never leave more sessions than the limit", async () => {
    await setLimit(1, 2);
    try {
      const rs = await behindAccountLock(A.STUDENT.id, Array.from({ length: 6 }, () => () => login(T0, A.STUDENT.username)));
      expect(rs.map((r) => r.status)).toEqual(Array(6).fill(200));
      expect((await sessionsOf(A.STUDENT.id)).length).toBe(6);
      expect(await live(A.STUDENT.id)).toEqual(rs.map((r) => sidOf(r.jar)).sort((x, y) => x - y).slice(-2));
    } finally {
      await setLimit(1, null);
    }
  });

  test("a password change that commits while a sign-in waits refuses it", async () => {
    const original = (await query<{ h: string }>(`SELECT password_hash AS h FROM public.user_accounts WHERE id = $1`, [A.STAFF.id])).rows[0].h;
    const other = await hashPassword("another-password", { ln: 12, r: 8, p: 1 });
    try {
      const [r] = await behindAccountLock(A.STAFF.id, [() => login(T0, A.STAFF.username)], (c) =>
        c.query(`UPDATE public.user_accounts SET password_hash = $2 WHERE id = $1`, [A.STAFF.id, other]),
      );
      expect({ status: r.status, code: r.body?.code }).toEqual({ status: 401, code: "INVALID_CREDENTIALS" });
      expect(await sessionsOf(A.STAFF.id)).toEqual([]);
    } finally {
      await query(`UPDATE public.user_accounts SET password_hash = $2 WHERE id = $1`, [A.STAFF.id, original]);
    }
  });
});
