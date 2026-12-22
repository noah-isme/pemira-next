/**
 * src/server/auth/require-auth.ts and token.ts on the seeded target schema (plan step 14), PGlite and Docker.
 * - expired and tampered tokens give the goldens' status and code;
 * - a token of a deactivated account or a revoked session is rejected on the next request;
 * - the four role variants of pemira-api/internal/http/middleware/auth.go, with Go's 403 messages;
 * - one indexed query per request; the token is read from the `pemira_access` cookie only.
 */
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const { requireAuth, SESSION_CHECK_SQL } = await import("@/server/auth/require-auth");
const { signAccessToken, ACCESS_COOKIE } = await import("@/server/auth/token");
const { ApiError } = await import("@/server/http/errors");
const { query } = await import("@/server/db");
const { withClock } = await import("@/server/clock");

type Role = keyof typeof TARGET_SEED.accounts;
const golden = (id: string) =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../../contract/golden/steps", `${id}.json`), "utf8")) as {
    status: number;
    body: { code: string; message: string };
  };

const req = (headers: Record<string, string> = {}) => new Request("http://127.0.0.1:3000/api/v1/auth/me", { headers });
const withCookie = (token: string) => req({ cookie: `other=1; ${ACCESS_COOKIE}=${token}` });

async function outcome(p: Promise<unknown>): Promise<{ status: number; code: string; message: string } | "ok"> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ApiError) return { status: e.status, code: e.code, message: e.message };
    throw e;
  }
}

async function newSession(accountId: number, expiresInMs = 86_400_000): Promise<number> {
  const r = await query<{ id: number }>(
    `INSERT INTO public.user_sessions (user_id, refresh_token_hash, expires_at) VALUES ($1, md5(random()::text), $2) RETURNING id`,
    [accountId, new Date(Date.now() + expiresInMs)],
  );
  return r.rows[0].id;
}

async function tokenFor(role: Role, opts: { sid?: number; at?: Date } = {}) {
  const a = TARGET_SEED.accounts[role] as { id: number; voterId?: number; tpsId?: number; lecturerId?: number; staffId?: number };
  const sid = opts.sid ?? (await newSession(a.id));
  const token = await signAccessToken({ id: a.id, role, voterId: a.voterId, tpsId: a.tpsId, lecturerId: a.lecturerId, staffId: a.staffId }, sid, { at: opts.at });
  return { token, sid, accountId: a.id };
}

beforeAll(async () => {
  await loadTargetSeed();
});

describe("401s: same status and code as the goldens", () => {
  test("no cookie: golden auth.me.anon (401 UNAUTHORIZED, Go's message)", async () => {
    const g = golden("auth.me.anon");
    expect(await outcome(requireAuth(req()))).toEqual({ status: g.status, code: g.body.code, message: g.body.message });
  });

  test("a garbage token (the harness's bogus session): golden auth.me.bad-token (401 INVALID_TOKEN)", async () => {
    const g = golden("auth.me.bad-token");
    expect(await outcome(requireAuth(withCookie("not-a-valid-token")))).toEqual({ status: g.status, code: g.body.code, message: g.body.message });
  });

  test("tampered tokens (payload changed, signature cut, other secret): the bad-token golden's status and code", async () => {
    const g = golden("auth.me.bad-token");
    const { token } = await tokenFor("STUDENT");
    const [h, p, s] = token.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    const forged = `${h}.${Buffer.from(JSON.stringify({ ...claims, role: "SUPER_ADMIN", sub: 8 })).toString("base64url")}.${s}`;
    const otherSecret = await signAccessToken({ id: 3, role: "STUDENT" }, claims.sid, { secret: "another-secret-another-secret-0000000000" });
    for (const t of [forged, `${h}.${p}.`, `${h}.${p}`, otherSecret]) {
      expect(await outcome(requireAuth(withCookie(t)))).toMatchObject({ status: g.status, code: g.body.code });
    }
  });

  test("an expired token: 401 TOKEN_EXPIRED (Go: middleware/auth.go; no golden records an expired token)", async () => {
    const { token } = await tokenFor("STUDENT", { at: new Date(Date.now() - 16 * 60_000) });
    expect(await outcome(requireAuth(withCookie(token)))).toEqual({ status: 401, code: "TOKEN_EXPIRED", message: "Token sudah kadaluarsa." });
    // expired and tampered: the signature is checked first, as in Go
    const [h, p] = token.split(".");
    expect(await outcome(requireAuth(withCookie(`${h}.${p}.AAAA`)))).toMatchObject({ status: 401, code: "INVALID_TOKEN" });
  });

  test("the token is read from the pemira_access cookie only: a valid token as Bearer or in another cookie is not a credential", async () => {
    const { token } = await tokenFor("ADMIN");
    const g = golden("auth.me.anon");
    expect(await outcome(requireAuth(req({ authorization: `Bearer ${token}` })))).toMatchObject({ status: g.status, code: g.body.code });
    expect(await outcome(requireAuth(req({ cookie: `pemira_refresh=${token}; access=${token}` })))).toMatchObject({ status: g.status, code: g.body.code });
    expect(await requireAuth(withCookie(token), "admin")).toMatchObject({ accountId: 1, role: "ADMIN" });
  });
});

describe("account and session checks on every request", () => {
  test("a deactivated account is rejected on the next request; reactivated, the same token works again", async () => {
    const { token } = await tokenFor("STAFF");
    expect(await requireAuth(withCookie(token))).toMatchObject({ accountId: 7, role: "STAFF", voterId: 6, staffId: 1 });
    await query(`UPDATE public.user_accounts SET is_active = false WHERE id = 7`);
    try {
      expect(await outcome(requireAuth(withCookie(token)))).toEqual({ status: 401, code: "SESSION_REVOKED", message: "Sesi sudah berakhir. Silakan masuk kembali." });
    } finally {
      await query(`UPDATE public.user_accounts SET is_active = true WHERE id = 7`);
    }
    expect(await outcome(requireAuth(withCookie(token)))).toBe("ok");
  });

  test("a revoked session is rejected on the next request; another session of the account is unaffected", async () => {
    const a = await tokenFor("LECTURER");
    const b = await tokenFor("LECTURER");
    expect(await outcome(requireAuth(withCookie(a.token)))).toBe("ok");
    await query(`UPDATE public.user_sessions SET revoked_at = now() WHERE id = $1`, [a.sid]);
    expect(await outcome(requireAuth(withCookie(a.token)))).toMatchObject({ status: 401, code: "SESSION_REVOKED" });
    expect(await outcome(requireAuth(withCookie(b.token)))).toBe("ok");
  });

  test("an expired session, a missing session and a session of another account are rejected", async () => {
    const expired = await tokenFor("STUDENT", { sid: await newSession(3, -60_000) });
    expect(await outcome(requireAuth(withCookie(expired.token)))).toMatchObject({ code: "SESSION_REVOKED" });
    const missing = await signAccessToken({ id: 3, role: "STUDENT" }, 987654);
    expect(await outcome(requireAuth(withCookie(missing)))).toMatchObject({ code: "SESSION_REVOKED" });
    const adminSid = await newSession(1);
    const stolenSid = await signAccessToken({ id: 3, role: "STUDENT" }, adminSid);
    expect(await outcome(requireAuth(withCookie(stolenSid)))).toMatchObject({ code: "SESSION_REVOKED" });
  });

  test("the session check uses the injected clock", async () => {
    const sid = await newSession(3, 3_600_000);
    const at = new Date(Date.now() + 2 * 3_600_000);
    const token = await signAccessToken({ id: 3, role: "STUDENT" }, sid, { at });
    expect(await withClock(at, () => outcome(requireAuth(withCookie(token))))).toMatchObject({ code: "SESSION_REVOKED" });
  });

  test("the role comes from the account row: a demoted admin's token no longer passes the admin variant", async () => {
    const { token } = await tokenFor("SUPER_ADMIN");
    expect(await outcome(requireAuth(withCookie(token), "admin"))).toBe("ok");
    await query(`UPDATE public.user_accounts SET role = 'VIEWER' WHERE id = 8`);
    try {
      expect(await outcome(requireAuth(withCookie(token), "admin"))).toMatchObject({ status: 403, code: "FORBIDDEN" });
    } finally {
      await query(`UPDATE public.user_accounts SET role = 'SUPER_ADMIN' WHERE id = 8`);
    }
  });

  test("one query per request, and it reaches the session and the account through indexes", async () => {
    const { token } = await tokenFor("ADMIN");
    const original = pg.Client.prototype.query;
    let calls = 0;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      calls++;
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      await requireAuth(withCookie(token), "admin");
    } finally {
      pg.Client.prototype.query = original;
    }
    expect(calls).toBe(1);

    const c = await connect();
    try {
      await c.query("SET enable_seqscan = off");
      const plan = (await c.query(`EXPLAIN ${SESSION_CHECK_SQL}`, [1, 1, new Date()])).rows.map((r) => r["QUERY PLAN"]).join("\n");
      // With seq scans priced out, both tables are reached through an index (on the tiny seeded table the
      // planner may prefer the partial expires_at index to the primary key; either is an index lookup).
      expect(plan).not.toMatch(/Seq Scan/);
      expect(plan).toMatch(/Index (Only )?Scan using \w+ on user_sessions/);
      expect(plan).toMatch(/Index Scan using user_accounts_pkey on user_accounts/);
    } finally {
      await c.end();
    }
  });
});

describe("the four role variants of Go's middleware/auth.go", () => {
  const ALL: Role[] = ["STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR", "ADMIN", "SUPER_ADMIN"];
  const expected: Record<string, { allowed: Role[]; message: string }> = {
    student: { allowed: ["STUDENT"], message: "Akses ditolak. Hanya untuk mahasiswa." },
    admin: { allowed: ["ADMIN", "SUPER_ADMIN"], message: "Akses ditolak. Hanya untuk admin." },
    tpsOperator: { allowed: ["TPS_OPERATOR", "ADMIN", "SUPER_ADMIN"], message: "Akses ditolak. Hanya untuk operator TPS atau admin." },
    adminOrTpsOperator: { allowed: ["ADMIN", "SUPER_ADMIN", "TPS_OPERATOR"], message: "Akses ditolak." },
    any: { allowed: ALL, message: "" },
  };
  for (const [variant, rule] of Object.entries(expected)) {
    test(`${variant}: ${rule.allowed.join(", ")} pass; everyone else 403 FORBIDDEN "${rule.message}"`, async () => {
      for (const role of ALL) {
        const { token, accountId, sid } = await tokenFor(role);
        const r = await outcome(requireAuth(withCookie(token), variant as "admin"));
        if (rule.allowed.includes(role)) {
          expect(r, `${variant} as ${role}`).toBe("ok");
          expect(await requireAuth(withCookie(token), variant as "admin")).toMatchObject({ accountId, sessionId: sid, role });
        } else expect(r, `${variant} as ${role}`).toEqual({ status: 403, code: "FORBIDDEN", message: rule.message });
      }
    });
  }

  test("a 401 comes before the role check (Go: JWTAuth runs first)", async () => {
    expect(await outcome(requireAuth(req(), "admin"))).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(await outcome(requireAuth(withCookie("x.y.z"), "student"))).toMatchObject({ status: 401, code: "INVALID_TOKEN" });
  });

  test("an explicit role list (voter pages: STUDENT, LECTURER, STAFF)", async () => {
    const voter = ["STUDENT", "LECTURER", "STAFF"] as const;
    expect(await outcome(requireAuth(withCookie((await tokenFor("LECTURER")).token), voter))).toBe("ok");
    expect(await outcome(requireAuth(withCookie((await tokenFor("ADMIN")).token), voter))).toEqual({ status: 403, code: "FORBIDDEN", message: "Akses ditolak." });
  });
});
