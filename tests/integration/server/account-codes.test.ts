/**
 * Activation and reset codes (plan step 17) through their Route Handlers, on PGlite and Docker. The parallel cases
 * run on Docker only (PGlite has one backend).
 */
process.env.DB_POOL_MAX = "10";
Object.assign(process.env, { AUTH_IP_LIMIT_PER_MINUTE: "1000", AUTH_HASH_CAP_PER_MINUTE: "2000" });
const PEPPER = "integration-account-code-pepper-current-01";
process.env.ACCOUNT_CODE_PEPPER = PEPPER;

import { createHash, createHmac, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { parseSetCookies } from "../../contract/lib/transport";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { dispatch } from "../support/dispatch";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";

// Counts the HMAC computations of the code (crypto itself is unchanged).
const hmacs = vi.hoisted(() => ({ count: 0 }));
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  const counted = (...args: Parameters<typeof real.createHmac>) => {
    hmacs.count++;
    return real.createHmac(...args);
  };
  return { ...real, createHmac: counted, default: { ...real, createHmac: counted } };
});

const { manualClock, withClock } = await import("@/server/clock");
const { query, withTx } = await import("@/server/db");
const { scryptComputations } = await import("@/server/auth/password");
const { issueAccountCodes } = await import("@/server/auth/account-codes");

const onDocker = testDb().engine === "docker";
const API = "http://localhost/api/v1";
const A = TARGET_SEED.accounts;
/** Accounts as the roll creates them, for the voters 5 and 7 who have none in the seed. */
const NEW = { id: 905, username: "2000000005", voterId: 5 };
const NEW2 = { id: 907, username: "2000000007", voterId: 7 };
const T0 = new Date("2026-12-22T03:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const clock = manualClock(T0);
let admin: string;
let ipCounter = 0;

type Body = Record<string, unknown> & { data?: Record<string, unknown>; code?: string };
type Answer = { status: number; body: Body; res: Response };

async function post(path: string, json: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await withClock(clock.now, () =>
    dispatch(`${API}${path}`, { method: "POST", headers: { origin: "http://localhost", "content-type": "application/json", ...headers }, body: JSON.stringify(json) }),
  );
  return { status: res.status, body: (await res.clone().json()) as Body, res };
}
/** A new address per call unless one is given, so the strict per-address limit matters only where it is tested. */
const setPassword = (identifier: string, code: string, new_password = "password-baru-1", ip = `10.0.${(++ipCounter >> 8) & 255}.${ipCounter & 255}`) =>
  post("/auth/set-password", { identifier, code, new_password }, { "x-real-ip": ip });
const issueFor = async (voterId: number) => {
  const r = await post(`/admin/voters/${voterId}/reset-code`, {}, { cookie: admin });
  expect(r.status).toBe(201);
  return r.body.data as { voter_id: number; identifier: string; name: string; purpose: string; code: string; expires_at: string };
};
const login = (username: string, password: string) => post("/auth/login", { username, password });

type Account = { password_hash: string | null; activated_at: Date | null };
const accountOf = async (id: number) => (await query<Account>("SELECT password_hash, activated_at FROM user_accounts WHERE id = $1", [id])).rows[0];
type Token = { id: number; purpose: string; code_digest: string; batch_id: string | null; issued_by_account_id: number | null; expires_at: Date; used_at: Date | null; revoked_at: Date | null };
const tokensOf = async (id: number) =>
  (await query<Token>("SELECT id, purpose, code_digest, batch_id, issued_by_account_id, expires_at, used_at, revoked_at FROM account_tokens WHERE account_id = $1 ORDER BY id", [id])).rows;
const audits = async (action: string) =>
  (await query<{ actor_account_id: number; entity_type: string; entity_id: string; metadata: Record<string, unknown> }>(
    "SELECT actor_account_id, entity_type, entity_id, metadata FROM admin_audit_log WHERE action = $1 ORDER BY id", [action])).rows;

/** Refused, and nothing changed: the account row (hash included), its codes and its sessions are as they were. */
async function changesNothing(accountId: number, attempt: () => Promise<Answer>) {
  const snapshot = async () =>
    (await query<{ s: string }>(
      `SELECT (SELECT a::text FROM user_accounts a WHERE id = $1) || (SELECT coalesce(string_agg(t::text, ',' ORDER BY id), '') FROM account_tokens t)
              || (SELECT coalesce(string_agg(s::text, ',' ORDER BY id), '') FROM user_sessions s WHERE user_id = $1) AS s`,
      [accountId],
    )).rows[0].s;
  const before = await snapshot();
  const { password_hash } = await accountOf(accountId);
  const scrypts = scryptComputations();
  const r = await attempt();
  expect({ status: r.status, code: r.body.code }).toEqual({ status: 400, code: "INVALID_CODE" });
  expect((await accountOf(accountId)).password_hash).toBe(password_hash);
  expect(await snapshot()).toBe(before);
  expect(scryptComputations()).toBe(scrypts);
}

beforeAll(async () => {
  await loadTargetSeed(T0);
});
beforeEach(async () => {
  clock.set(T0);
  await query("DELETE FROM user_accounts WHERE id = ANY($1::bigint[])", [[NEW.id, NEW2.id]]);
  await query("DELETE FROM account_tokens");
  await query("DELETE FROM auth_throttle");
  await query("DELETE FROM admin_audit_log");
  for (const n of [NEW, NEW2]) {
    await query("INSERT INTO user_accounts (id, username, full_name, role, voter_id) VALUES ($1, $2, 'Mahasiswa Contoh', 'STUDENT', $3)", [n.id, n.username, n.voterId]);
  }
  admin = await withClock(clock.now, () => sessionCookie(A.ADMIN.id));
  await query("UPDATE user_sessions SET expires_at = $1 WHERE user_id = $2", [new Date(T0.getTime() + 30 * DAY), A.ADMIN.id]);
});

describe("issuing", () => {
  test("an account without a password gets an ACTIVATE code for 7 days, one with a password a RESET code for 15 minutes", async () => {
    const activate = await issueFor(NEW.voterId);
    expect(activate).toEqual({
      voter_id: NEW.voterId,
      identifier: NEW.username,
      name: "Mahasiswa Contoh Lima", // the voter's, not the account's
      purpose: "ACTIVATE",
      code: expect.stringMatching(/^[2-9A-HJ-NP-Z]{12}$/),
      expires_at: new Date(T0.getTime() + 7 * DAY).toISOString(),
    });
    const reset = await issueFor(A.STUDENT.voterId);
    expect(reset).toMatchObject({ purpose: "RESET", expires_at: new Date(T0.getTime() + 15 * MINUTE).toISOString() });
    expect(await tokensOf(A.STUDENT.id)).toMatchObject([{ purpose: "RESET", batch_id: null, issued_by_account_id: A.ADMIN.id, used_at: null, revoked_at: null }]);
  });

  test("the stored digest is the HMAC-SHA-256 of the code under the pepper, with the key id, and not its plain SHA-256", async () => {
    const { code } = await issueFor(NEW.voterId);
    const [{ code_digest }] = await tokensOf(NEW.id);
    expect(code_digest).toBe(`k1:${createHmac("sha256", PEPPER).update(code).digest("hex")}`);
    expect(code_digest).not.toContain(createHash("sha256").update(code).digest("hex"));
  });

  test("neither the pepper nor a code is in any table", async () => {
    const { code } = await issueFor(NEW.voterId);
    expect((await setPassword(NEW.username, code)).status).toBe(200);
    const { code: second } = await issueFor(NEW.voterId);
    const [, { code_digest }] = await tokensOf(NEW.id);
    const tables = (
      await query<{ t: string }>(
        `SELECT format('%I.%I', schemaname, tablename) AS t FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
      )
    ).rows.map((r) => r.t);
    expect(tables).toContain("public.account_tokens");
    let dump = "";
    for (const t of tables) dump += (await query<{ row: string }>(`SELECT x::text AS row FROM ${t} x`)).rows.map((r) => r.row).join("\n") + "\n";
    dump = dump.toLowerCase();
    expect(dump).toContain(code_digest); // the dump holds the rows
    const pepper = Buffer.from(PEPPER);
    const forms = [PEPPER, pepper.toString("hex"), pepper.toString("base64"), pepper.toString("base64url")];
    for (const c of [code, second]) forms.push(c, c.replace(/(.{4})(?=.)/g, "$1-"), Buffer.from(c).toString("hex"));
    for (const secret of forms) expect(dump).not.toContain(secret.toLowerCase());
  });

  test("a new code replaces the one the voter still has", async () => {
    const first = await issueFor(NEW.voterId);
    const second = await issueFor(NEW.voterId);
    expect((await tokensOf(NEW.id)).map((t) => t.revoked_at)).toEqual([T0, null]);
    await changesNothing(NEW.id, () => setPassword(NEW.username, first.code));
    expect((await setPassword(NEW.username, second.code)).status).toBe(200);
  });

  test("many voters in one transaction under a batch id; a live code is kept, a rollback leaves nothing", async () => {
    const actor = { accountId: A.ADMIN.id, requestId: "req-1" };
    const kept = await issueFor(NEW.voterId);
    const batchId = randomUUID();
    const input = { accountIds: [NEW.id, NEW2.id, A.STUDENT.id], purposes: ["ACTIVATE"] as const, live: "keep" as const, batchId, actor };
    await expect(withClock(clock.now, () => withTx(async (tx) => { await issueAccountCodes(tx, input); throw new Error("stop"); }))).rejects.toThrow("stop");
    expect(await tokensOf(NEW2.id)).toEqual([]);

    const issued = await withClock(clock.now, () => withTx((tx) => issueAccountCodes(tx, input)));
    // Voter 5 has a live code and the student is activated: neither gets one.
    expect(issued.map((c) => c.accountId)).toEqual([NEW2.id]);
    expect(await tokensOf(NEW2.id)).toMatchObject([{ purpose: "ACTIVATE", batch_id: batchId, revoked_at: null }]);
    expect((await audits("account.code.issue")).at(-1)).toMatchObject({ actor_account_id: A.ADMIN.id, entity_type: "account_code_batch", entity_id: batchId, metadata: { count: 1 } });
    expect(await withClock(clock.now, () => withTx((tx) => issueAccountCodes(tx, input)))).toEqual([]);
    expect(await audits("account.code.issue")).toHaveLength(2);
    expect((await setPassword(NEW.username, kept.code)).status).toBe(200);
    expect((await setPassword(NEW2.username, issued[0].code)).status).toBe(200);
  });

  test("refused for anyone but ADMIN and SUPER_ADMIN, a bad or unknown voter, a voter without an account, a blocked account", async () => {
    const url = `/admin/voters/${NEW.voterId}/reset-code`;
    expect((await post(url, {})).status).toBe(401);
    for (const a of [A.STUDENT, A.LECTURER, A.STAFF, A.TPS_OPERATOR]) {
      expect((await post(url, {}, { cookie: await withClock(clock.now, () => sessionCookie(a.id)) })).status).toBe(403);
    }
    expect(await tokensOf(NEW.id)).toEqual([]);
    expect((await post(url, {}, { cookie: await withClock(clock.now, () => sessionCookie(A.SUPER_ADMIN.id)) })).status).toBe(201);
    const asAdmin = async (id: string | number) => {
      const r = await post(`/admin/voters/${id}/reset-code`, {}, { cookie: admin });
      return `${r.status} ${r.body.code}`;
    };
    expect(await asAdmin("x")).toBe("400 VALIDATION_ERROR");
    expect(await asAdmin(999)).toBe("404 VOTER_NOT_FOUND");
    await query("DELETE FROM user_accounts WHERE id = $1", [NEW2.id]);
    expect(await asAdmin(NEW2.voterId)).toBe("409 ACCOUNT_MISSING");
    await query("UPDATE user_accounts SET is_active = false WHERE id = $1", [NEW.id]);
    expect(await asAdmin(NEW.voterId)).toBe("409 ACCOUNT_INACTIVE");
  });
});

describe("setting a password", () => {
  test("a code works once: it sets the password, activates the account and the voter can sign in", async () => {
    expect((await login(NEW.username, "password-baru-1")).status).toBe(401);
    const { code } = await issueFor(NEW.voterId);
    const typed = ` ${code.toLowerCase().replace(/(.{4})(?=.)/g, "$1-")} `;
    const r = await setPassword(NEW.username, typed);
    expect(r.status).toBe(200);
    expect(r.res.headers.getSetCookie()).toEqual([]);
    expect(await accountOf(NEW.id)).toEqual({ password_hash: expect.stringMatching(/^\$scrypt\$/), activated_at: T0 });
    expect((await tokensOf(NEW.id))[0]).toMatchObject({ used_at: T0, revoked_at: null });
    expect((await login(NEW.username, "password-baru-1")).status).toBe(200);
    await changesNothing(NEW.id, () => setPassword(NEW.username, code, "password-lain-2"));
  });

  test("no code, a wrong, expired, used or revoked code changes nothing", async () => {
    const id = A.STUDENT.id;
    const wrong = "ABCDEFGH2345";
    await changesNothing(id, () => setPassword(A.STUDENT.username, wrong)); // no code was ever issued
    const { code } = await issueFor(A.STUDENT.voterId);
    await changesNothing(id, () => setPassword(A.STUDENT.username, wrong));
    await changesNothing(id, () => setPassword(A.STUDENT.username, "not a code"));
    clock.advance(15 * MINUTE); // the last instant is excluded
    await changesNothing(id, () => setPassword(A.STUDENT.username, code));
    clock.set(T0);
    await query("UPDATE account_tokens SET revoked_at = $1", [T0]);
    await changesNothing(id, () => setPassword(A.STUDENT.username, code));
    await query("UPDATE account_tokens SET revoked_at = NULL, used_at = $1", [T0]);
    await changesNothing(id, () => setPassword(A.STUDENT.username, code));
    // Live again, one millisecond before its expiry: the refusals above were for the reasons given.
    await query("UPDATE account_tokens SET used_at = NULL");
    clock.advance(15 * MINUTE - 1);
    expect((await setPassword(A.STUDENT.username, code, FIXTURE_PASSWORD)).status).toBe(200);
    expect((await setPassword("2999999999", code)).body.code).toBe("INVALID_CODE");
  });

  test("an ACTIVATE code expires after 7 days", async () => {
    const { code } = await issueFor(NEW.voterId);
    clock.advance(7 * DAY);
    await changesNothing(NEW.id, () => setPassword(NEW.username, code));
    clock.advance(-1);
    expect((await setPassword(NEW.username, code)).status).toBe(200);
  });

  test("a code of voter A does nothing for voter B", async () => {
    const a = await issueFor(NEW.voterId);
    await issueFor(NEW2.voterId);
    await changesNothing(NEW2.id, () => setPassword(NEW2.username, a.code));
    expect((await setPassword(NEW.username, a.code)).status).toBe(200);
  });

  test("a code does nothing for the other purpose", async () => {
    // An activation code of an account that has a password by now.
    const activate = await issueFor(NEW.voterId);
    await query("UPDATE user_accounts SET password_hash = (SELECT password_hash FROM user_accounts WHERE id = $2), activated_at = $3 WHERE id = $1", [NEW.id, A.STUDENT.id, T0]);
    await changesNothing(NEW.id, () => setPassword(NEW.username, activate.code));
    // A reset code of an account without one.
    const reset = await issueFor(NEW.voterId);
    expect(reset.purpose).toBe("RESET");
    await query("UPDATE user_accounts SET password_hash = NULL, activated_at = NULL WHERE id = $1", [NEW.id]);
    await changesNothing(NEW.id, () => setPassword(NEW.username, reset.code));
  });

  test("a blocked account's code does nothing", async () => {
    const { code } = await issueFor(NEW.voterId);
    await query("UPDATE user_accounts SET is_active = false WHERE id = $1", [NEW.id]);
    await changesNothing(NEW.id, () => setPassword(NEW.username, code));
  });

  test("it revokes the account's sessions, and the next request with an old cookie fails", async () => {
    const signedIn = await login(A.STUDENT.username, FIXTURE_PASSWORD);
    const cookie = [...parseSetCookies(signedIn.res.headers.getSetCookie())].map(([k, v]) => `${k}=${v}`).join("; ");
    const me = async () => {
      const r = await withClock(clock.now, () => dispatch(`${API}/auth/me`, { headers: { cookie } }));
      return `${r.status} ${((await r.json()) as Body).code ?? ""}`.trim();
    };
    const { code } = await issueFor(A.STUDENT.voterId);
    expect(await me()).toBe("200");
    expect((await setPassword(A.STUDENT.username, code, FIXTURE_PASSWORD)).status).toBe(200);
    expect(await me()).toBe("401 SESSION_REVOKED");
    expect((await post("/auth/refresh", {}, { cookie })).status).toBe(401);
    expect((await login(A.STUDENT.username, FIXTURE_PASSWORD)).status).toBe(200);
  });

  test("attempts go through the throttle before any HMAC or hash work, and a refused one does not use the code", async () => {
    const { code } = await issueFor(NEW.voterId);
    const from = "192.0.2.7";
    hmacs.count = 0;
    for (let i = 0; i < 5; i++) expect((await setPassword(NEW.username, "ABCDEFGH2345", undefined, from)).status).toBe(400);
    expect(hmacs.count).toBe(5);
    const scrypts = scryptComputations();
    const refused = await setPassword(NEW.username, code, undefined, from);
    expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 429, code: "RATE_LIMIT_EXCEEDED" });
    expect(Number(refused.res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(hmacs.count).toBe(5);
    expect(scryptComputations()).toBe(scrypts);
    expect((await tokensOf(NEW.id))[0].used_at).toBeNull();
    // From elsewhere the owner is not locked out.
    expect((await setPassword(NEW.username, code)).status).toBe(200);
    expect(scryptComputations()).toBe(scrypts + 1);
  });

  test("malformed input is refused before an attempt is counted", async () => {
    const { code } = await issueFor(NEW.voterId);
    const status = async (body: unknown) => (await post("/auth/set-password", body)).status;
    expect(await status([])).toBe(400);
    expect(await status({ identifier: 1, code, new_password: "password-baru-1" })).toBe(400);
    for (const body of [
      {},
      { identifier: NEW.username, new_password: "password-baru-1" },
      { identifier: NEW.username, code: "", new_password: "password-baru-1" },
      { identifier: NEW.username, code },
      { identifier: NEW.username, code, new_password: "pendek1" },
      { identifier: NEW.username, code, new_password: " ".repeat(9) },
      { identifier: NEW.username, code, new_password: "x".repeat(1025) },
      { identifier: "a\u0000b", code, new_password: "password-baru-1" },
      { identifier: NEW.username, code: "A".repeat(101), new_password: "password-baru-1" },
    ]) expect(await status(body), JSON.stringify(body).slice(0, 80)).toBe(422);
    expect((await query("SELECT 1 FROM auth_throttle")).rows).toEqual([]);
    expect((await accountOf(NEW.id)).password_hash).toBeNull();
    // Go's route, which reset a password from the identifier alone, does not exist.
    expect((await dispatch(`${API}/auth/reset-password`, { method: "POST" })).status).toBe(404);
  });

  test("issuing and using a code write one audit row each, without the code", async () => {
    const { code } = await issueFor(NEW.voterId);
    await setPassword(NEW.username, "ABCDEFGH2345");
    expect((await setPassword(NEW.username, code)).status).toBe(200);
    const issue = await audits("account.code.issue");
    const use = await audits("account.code.use");
    expect(issue).toEqual([{ actor_account_id: A.ADMIN.id, entity_type: "account", entity_id: String(NEW.id), metadata: { count: 1, purposes: ["ACTIVATE"], replaced: 0 } }]);
    expect(use).toEqual([{ actor_account_id: NEW.id, entity_type: "account", entity_id: String(NEW.id), metadata: { purpose: "ACTIVATE", code_id: expect.any(Number), sessions_revoked: 0 } }]);
  });

  test.runIf(onDocker)("ten parallel uses of one code: one succeeds; ten parallel issues: one live code", async () => {
    const { code } = await issueFor(NEW.voterId);
    const uses = await Promise.all(Array.from({ length: 10 }, (_, i) => setPassword(NEW.username, code, `password-baru-${i}`)));
    expect(uses.map((r) => r.status).sort()).toEqual([200, ...Array<number>(9).fill(400)]);
    const winner = uses.findIndex((r) => r.status === 200);
    expect((await login(NEW.username, `password-baru-${winner}`)).status).toBe(200);
    expect(await audits("account.code.use")).toHaveLength(1);

    await Promise.all(Array.from({ length: 10 }, () => issueFor(NEW.voterId)));
    expect((await tokensOf(NEW.id)).filter((t) => !t.used_at && !t.revoked_at)).toHaveLength(1);
  });
});

/** Last: it replaces the module instances (the environment is read once per instance; the pool is shared). */
test("pepper rotation: a code of the previous pepper still verifies, new codes use only the current one", async () => {
  const old = await issueFor(NEW.voterId);
  const rotated = "integration-account-code-pepper-rotated-02";
  const env = { ...process.env };
  try {
    Object.assign(process.env, { ACCOUNT_CODE_PEPPER: rotated, ACCOUNT_CODE_PEPPER_ID: "k2", ACCOUNT_CODE_PEPPER_PREVIOUS: PEPPER, ACCOUNT_CODE_PEPPER_PREVIOUS_ID: "k1" });
    vi.resetModules();
    const fresh = await issueFor(NEW2.voterId);
    expect((await tokensOf(NEW2.id))[0].code_digest).toBe(`k2:${createHmac("sha256", rotated).update(fresh.code).digest("hex")}`);
    expect((await setPassword(NEW.username, old.code)).status).toBe(200);
    expect((await setPassword(NEW2.username, fresh.code)).status).toBe(200);

    // After the rotation the old pepper is gone, and with it every code issued under it.
    const [{ id }] = await tokensOf(NEW.id);
    await query("UPDATE account_tokens SET used_at = NULL WHERE id = $1", [id]);
    await query("UPDATE user_accounts SET password_hash = NULL, activated_at = NULL WHERE id = $1", [NEW.id]);
    delete process.env.ACCOUNT_CODE_PEPPER_PREVIOUS;
    delete process.env.ACCOUNT_CODE_PEPPER_PREVIOUS_ID;
    vi.resetModules();
    await changesNothing(NEW.id, () => setPassword(NEW.username, old.code));
  } finally {
    process.env = env;
    vi.resetModules();
  }
});
