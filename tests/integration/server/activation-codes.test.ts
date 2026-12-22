/** Activation codes in bulk (plan step 29) through the Route Handlers, on PGlite and Docker. */
process.env.DB_POOL_MAX = "10";
Object.assign(process.env, { AUTH_IP_LIMIT_PER_MINUTE: "10000", AUTH_HASH_CAP_PER_MINUTE: "20000" });
import type { Client } from "pg";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { interleave } from "../support/concurrency";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { pausedAfter } from "../support/pause";
import { csv, importRoll, snapshot } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";
import { api, type Answer } from "../support/voting";
import { callsFor } from "../sweep/calls";
import { discoverRoutes } from "../sweep/registry";

const { withClock } = await import("@/server/clock");
const { query } = await import("@/server/db");
const { issueActivationCodes, revokeActivationCodes } = await import("@/server/roll/activation");
const { NO_FILTER } = await import("@/server/roll/queries");
const { formatCode } = await import("@/utils/accountCode");

const A = TARGET_SEED.accounts;
/** Seeded election 2 is in registration and has no voters. */
const E = 2;
const DAY = 86_400_000;
const actor = { accountId: A.ADMIN.id, sessionId: 1, requestId: "test" };
const cookies: Record<string, string> = {};
let admin = "";
let stub: Awaited<ReturnType<typeof startStorageStub>>;

const path = (election = E) => `/admin/elections/${election}/voters/activation-codes`;
const issue = (filter?: object, election = E, cookie: string | null = admin) => api(cookie, "POST", path(election), filter ? { filter } : {});
const revoke = (body: object, election = E, cookie: string | null = admin) => api(cookie, "POST", `${path(election)}/revoke`, body);
const batches = async (election = E) => (await api(admin, "GET", path(election))).body.data.items as Record<string, unknown>[];
const activate = (identifier: string, code: string, new_password = "sandi-aktivasi-1") => api(null, "POST", "/auth/set-password", { identifier, code, new_password });
const login = (username: string, password: string) => api(null, "POST", "/auth/login", { username, password });
const enrol = async (election: number, ...rows: string[]) => {
  const r = await importRoll(admin, election, csv(...rows));
  expect(r.commit.status, r.commit.text).toBe(200);
};
type Code = { voter_id: number; identifier: string; name: string; code: string };
const codesOf = (r: Answer) => new Map((r.body.data.codes as Code[]).map((c) => [c.identifier, c.code]));
const audits = async (action: string) =>
  (await query("SELECT actor_account_id, entity_type, entity_id, metadata FROM admin_audit_log WHERE action = $1 ORDER BY id", [action])).rows;
const invalid = { status: 400, body: { code: "INVALID_CODE" } };
const none = { live_code: 0, activated: 0, inactive: 0, no_account: 0 };

beforeAll(async () => {
  stub = await startStorageStub();
  await loadTargetSeed();
  for (const [role, a] of Object.entries(A)) cookies[role] = await sessionCookie(a.id);
  admin = cookies.ADMIN;
});
afterAll(() => stub?.stop());
beforeEach(async () => {
  await query("DELETE FROM voter_status WHERE election_id = $1", [E]);
  await query("DELETE FROM election_voters WHERE election_id = $1", [E]);
  await query("DELETE FROM user_accounts WHERE username LIKE 'K%'");
  await query("DELETE FROM account_tokens");
  await query("DELETE FROM admin_audit_log");
  await query("DELETE FROM auth_throttle");
  await enrol(E, "K001,Žoë Ünal,Fakultas Contoh Teknik,,2022,,,", "K002,Dua,Fakultas Contoh Ekonomi,,2023,,,", "K003,Dosen,,,,,,LECTURER");
});

describe(`bulk activation codes on ${testDb().engine}`, () => {
  test("an imported voter cannot sign in before activating, and can after", async () => {
    for (const password of ["", "K001", "sandi-aktivasi-1"]) expect((await login("K001", password)).status).toBeGreaterThanOrEqual(400);
    const r = await issue();
    expect(r.status, r.text).toBe(201);
    expect(r.body.data).toMatchObject({ batch_id: expect.stringMatching(/^[0-9a-f-]{36}$/), issued: 3, skipped: none });
    expect(r.body.data.codes).toContainEqual({ voter_id: expect.any(Number), identifier: "K001", name: "Žoë Ünal", code: expect.stringMatching(/^[2-9A-HJ-NP-Z]{12}$/) });
    expect((await login("K001", "sandi-aktivasi-1")).status).toBe(401);
    // A code belongs to one voter, and works once.
    expect(await activate("K002", codesOf(r).get("K001")!)).toMatchObject(invalid);
    expect((await activate("K001", codesOf(r).get("K001")!)).status).toBe(200);
    expect((await login("K001", "sandi-aktivasi-1")).status).toBe(200);
    expect(await activate("K001", codesOf(r).get("K001")!)).toMatchObject(invalid);
  });

  test("a NIM alone gives nothing on any endpoint", async () => {
    await issue();
    const state = async () =>
      (await query("SELECT a.password_hash, a.activated_at, (SELECT count(*) FROM user_sessions s WHERE s.user_id = a.id) AS sessions, t.used_at, t.revoked_at FROM user_accounts a JOIN account_tokens t ON t.account_id = a.id WHERE a.username = 'K001'")).rows;
    const before = await state();
    expect(before).toEqual([{ password_hash: null, activated_at: null, sessions: 0, used_at: null, revoked_at: null }]);
    const guesses = [{}, { code: "" }, { code: "K001" }, { code: "ABCDEFGH2345" }].map((g) => ({
      identifier: "K001", username: "K001", nim: "K001", password: "K001", new_password: "sandi-tebakan-1", confirm_password: "sandi-tebakan-1", ...g,
    }));
    let calls = 0;
    for (const r of discoverRoutes()) {
      const mod = (await import(r.file)) as Record<string, unknown>;
      const [call] = callsFor(r, [1]);
      if (!call) continue;
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((m) => mod[m])) {
        for (const body of method === "GET" || method === "DELETE" ? [undefined] : guesses) {
          calls++;
          const url = method === "GET" ? `${call.url}?nim=K001&identifier=K001&username=K001` : call.url;
          const res = await dispatch(url, { method, headers: { origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: body && JSON.stringify(body) });
          const cookie = res.headers.get("set-cookie") ?? "";
          expect(/pemira_(access|refresh)=[^;]/.test(cookie), `${method} ${r.template} sets a session`).toBe(false);
        }
      }
    }
    expect(calls).toBeGreaterThan(50);
    expect(await state()).toEqual(before);
  });

  test("a second issuance has nothing to issue, and the first batch stays valid", async () => {
    const first = await issue();
    const before = await snapshot();
    const second = await issue();
    expect(second).toMatchObject({ status: 200, body: { data: { batch_id: null, expires_at: null, issued: 0, codes: [], skipped: { ...none, live_code: 3 } } } });
    expect(await snapshot()).toEqual(before);
    for (const [nim, code] of codesOf(first)) expect((await activate(nim, code)).status).toBe(200);
  });

  test("who is skipped is counted by reason; only the filtered voters get a code", async () => {
    const one = await issue({ search: "k001" });
    expect(one.body.data).toMatchObject({ issued: 1, codes: [{ identifier: "K001" }] });
    expect((await activate("K001", codesOf(one).get("K001")!)).status).toBe(200);
    expect((await issue({ faculty_code: "FEB", cohort_year: 2023, voter_type: "student" })).body.data).toMatchObject({ issued: 1, codes: [{ identifier: "K002" }] });
    await enrol(E, "K004,Blokir,,,2022,,,", "K005,Admin,,,2022,,,", "K006,Baru,,,2022,,,");
    const [blocked] = (await query<{ id: number }>("SELECT id FROM election_voters WHERE election_id = $1 AND nim = 'K004'", [E])).rows;
    expect((await api(admin, "POST", `/admin/elections/${E}/voters/${blocked.id}/blacklist`, {})).status).toBe(200);
    // An account that has become something else than a voter's never gets a code here.
    await query("UPDATE user_accounts SET role = 'ADMIN' WHERE username = 'K005'");
    const rest = await issue();
    expect(rest.body.data).toMatchObject({ issued: 2, skipped: { live_code: 1, activated: 1, inactive: 1, no_account: 1 } });
    expect([...codesOf(rest).keys()].sort()).toEqual(["K003", "K006"]);
  });

  test("the voter list shows and filters the activation status", async () => {
    const r = await issue({ search: "K001" });
    await activate("K001", codesOf(r).get("K001")!);
    await issue({ search: "K002" });
    const list = async (q = "") => ((await api(admin, "GET", `/admin/elections/${E}/voters${q}`)).body.data.items ?? []).map((v: { nim: string; activation_status: string }) => `${v.nim} ${v.activation_status}`).sort();
    expect(await list()).toEqual(["K001 ACTIVE", "K002 CODE_ISSUED", "K003 NO_CODE"]);
    for (const [status, nim] of [["ACTIVE", "K001"], ["CODE_ISSUED", "K002"], ["NO_CODE", "K003"]]) expect(await list(`?activation_status=${status}`)).toEqual([`${nim} ${status}`]);
    expect(await list("?activation_status=NO_ACCOUNT")).toEqual([]);
    expect((await api(admin, "GET", `/admin/elections/${E}/voters?activation_status=x`)).status).toBe(400);
    // An expired code is no code.
    const later = new Date(Date.now() + 7 * DAY + 1000);
    await query("UPDATE user_sessions SET expires_at = now() + interval '30 days' WHERE user_id = $1", [A.ADMIN.id]);
    await withClock(() => later, async () => {
      const cookie = await sessionCookie(A.ADMIN.id);
      await query("UPDATE user_sessions SET expires_at = now() + interval '30 days' WHERE user_id = $1", [A.ADMIN.id]);
      expect((await api(cookie, "GET", `/admin/elections/${E}/voters?activation_status=NO_CODE`)).body.data.total_items).toBe(2);
    });
  });

  test("codes are stored as keyed digests only; one audit row names the admin, the batch and the count", async () => {
    const r = await issue();
    const { batch_id, codes } = r.body.data as { batch_id: string; codes: Code[] };
    const stored = (await query<{ code_digest: string; batch_id: string; issued_by_account_id: number; purpose: string }>("SELECT code_digest, batch_id, issued_by_account_id, purpose FROM account_tokens")).rows;
    expect(stored).toHaveLength(3);
    for (const t of stored) expect(t).toEqual({ code_digest: expect.stringMatching(/^[\w-]{1,16}:[0-9a-f]{64}$/), batch_id, issued_by_account_id: A.ADMIN.id, purpose: "ACTIVATE" });
    expect(await audits("account.code.issue")).toEqual([
      { actor_account_id: A.ADMIN.id, entity_type: "account_code_batch", entity_id: batch_id, metadata: { election_id: E, count: 3, purposes: ["ACTIVATE"], replaced: 0 } },
    ]);
    const tables = (await query<{ t: string }>("SELECT relname::text AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'")).rows;
    for (const { t } of tables) {
      const text = (await query<{ x: string }>(`SELECT x::text AS x FROM public."${t}" x`)).rows.map((x) => x.x).join("\n").toUpperCase();
      for (const { code } of codes) for (const form of [code, formatCode(code), Buffer.from(code).toString("hex").toUpperCase()]) expect(text.includes(form), t).toBe(false);
    }
  });

  test("no endpoint returns an issued code again", async () => {
    const issued = await issue();
    const codes = [...codesOf(issued).values()];
    const batch_id = issued.body.data.batch_id as string;
    const answers = [await issue(), await revoke({ batch_id }), await revoke({ filter: {} })].map((r) => r.text);
    let calls = 0;
    for (const r of discoverRoutes()) {
      const mod = (await import(r.file)) as Record<string, unknown>;
      if (!mod.GET || r.template.includes("/cron")) continue;
      const own = r.params.includes("voterID") ? (await query<{ id: number }>("SELECT id FROM election_voters WHERE election_id = $1", [E])).rows.map((v) => v.id) : [null];
      for (const id of own) {
        const [call] = callsFor(r, [1]);
        if (!call) continue;
        const url = r.template.replace(/\{(\w+)\}/g, (_m, p: string) => (p === "electionID" || p === "electionId" ? String(E) : p === "voterID" ? String(id) : call.params[p]));
        const res = await dispatch(`http://localhost${url}`, { headers: { cookie: await sessionCookie(A.ADMIN.id) } });
        const bytes = new Uint8Array(await res.arrayBuffer());
        calls++;
        answers.push(bytes[0] === 0x50 && bytes[1] === 0x4b ? Object.values(unzipSync(bytes)).map((f) => strFromU8(f)).join("\n") : strFromU8(bytes));
      }
    }
    expect(calls).toBeGreaterThan(30);
    expect(answers.some((a) => a.includes(batch_id))).toBe(true);
    expect(answers.some((a) => a.includes("K001"))).toBe(true);
    for (const code of codes) for (const a of answers) expect(a.includes(code) || a.includes(formatCode(code))).toBe(false);
  });

  test("a lost answer: the batch is listed, its count is shown first, it is revoked by its id, and a new one can be issued", async () => {
    const lost = await issue(); // the admin never sees it
    const [listed] = await batches();
    expect(listed).toEqual({ batch_id: lost.body.data.batch_id, issued_at: expect.any(String), issued_by: A.ADMIN.username, count: 3, live: 3, used: 0 });
    const batch_id = listed.batch_id as string;
    expect((await activate("K003", codesOf(lost).get("K003")!)).status).toBe(200);

    const before = await snapshot();
    expect(await revoke({ batch_id })).toMatchObject({ status: 200, body: { data: { count: 2, revoked: false } } });
    expect(await revoke({ batch_id, confirm_count: 3 })).toMatchObject({ status: 409, body: { code: "COUNT_CHANGED", details: { count: 2 } } });
    expect(await snapshot()).toEqual(before);
    expect(await revoke({ batch_id, confirm_count: 2 })).toMatchObject({ status: 200, body: { data: { count: 2, revoked: true } } });
    expect(await audits("account.code.revoke")).toEqual([
      { actor_account_id: A.ADMIN.id, entity_type: "account_code_batch", entity_id: batch_id, metadata: { election_id: E, count: 2, other_elections: 0, batch_ids: [batch_id] } },
    ]);
    expect(await batches()).toMatchObject([{ batch_id, count: 3, live: 0, used: 1 }]);
    expect(await activate("K001", codesOf(lost).get("K001")!)).toMatchObject(invalid);
    // Nothing left: no change and no second audit row.
    expect((await revoke({ batch_id, confirm_count: 0 })).body.data).toEqual({ count: 0, other_elections: 0, revoked: false });
    expect(await audits("account.code.revoke")).toHaveLength(1);

    const again = await issue();
    expect(again.body.data).toMatchObject({ issued: 2, skipped: { ...none, activated: 1 } });
    expect((await activate("K001", codesOf(again).get("K001")!)).status).toBe(200);
    expect((await login("K003", "sandi-aktivasi-1")).status).toBe(200);
  });

  test("revoking by filter reaches the codes of its voters only, and no reset code", async () => {
    const r = await issue();
    await activate("K003", codesOf(r).get("K003")!);
    const [k003] = (await query<{ voter_id: number }>("SELECT voter_id FROM user_accounts WHERE username = 'K003'")).rows;
    const reset = await api(admin, "POST", `/admin/voters/${k003.voter_id}/reset-code`);
    expect(reset.body.data.purpose).toBe("RESET");
    expect((await revoke({ filter: { search: "K002" } })).body.data).toEqual({ count: 1, other_elections: 0, revoked: false });
    expect((await revoke({ filter: { search: "K002" }, confirm_count: 1 })).body.data).toEqual({ count: 1, other_elections: 0, revoked: true });
    expect(await activate("K002", codesOf(r).get("K002")!)).toMatchObject(invalid);
    expect((await revoke({ filter: {} })).body.data.count).toBe(1);
    expect((await activate("K003", reset.body.data.code, "sandi-kedua-22")).status).toBe(200);
    expect((await activate("K001", codesOf(r).get("K001")!)).status).toBe(200);
    expect(await audits("account.code.revoke")).toEqual([
      { actor_account_id: A.ADMIN.id, entity_type: "election", entity_id: String(E), metadata: { election_id: E, count: 1, other_elections: 0, batch_ids: [r.body.data.batch_id] } },
    ]);
  });

  test("a batch belongs to its election", async () => {
    const batch_id = (await issue()).body.data.batch_id;
    expect(await batches(1)).toEqual([]);
    expect(await revoke({ batch_id, confirm_count: 3 }, 1)).toMatchObject({ status: 404, body: { code: "BATCH_NOT_FOUND" } });
    for (const r of [await issue(undefined, 9999), await revoke({ filter: {} }, 9999), await api(admin, "GET", path(9999))]) expect(r).toMatchObject({ status: 404, body: { code: "ELECTION_NOT_FOUND" } });
    expect(await batches()).toMatchObject([{ live: 3 }]);
  });

  test("one voter gets a new code: it replaces the one from the batch, which counts one less", async () => {
    const r = await issue();
    const [k001] = (await query<{ voter_id: number }>("SELECT voter_id FROM user_accounts WHERE username = 'K001'")).rows;
    const single = await api(admin, "POST", `/admin/voters/${k001.voter_id}/reset-code`);
    expect(single).toMatchObject({ status: 201, body: { data: { purpose: "ACTIVATE", identifier: "K001" } } });
    expect(await batches()).toMatchObject([{ count: 3, live: 2 }]);
    expect(await activate("K001", codesOf(r).get("K001")!)).toMatchObject(invalid);
    expect((await activate("K001", single.body.data.code)).status).toBe(200);
  });

  test("a code expires after 7 days", async () => {
    const at = new Date();
    const r = await withClock(() => at, () => issue());
    expect(r.body.data.expires_at).toBe(new Date(at.getTime() + 7 * DAY).toISOString());
    const [a, b] = [...codesOf(r)];
    expect((await withClock(() => new Date(at.getTime() + 7 * DAY - 1000), () => activate(...a))).status).toBe(200);
    expect(await withClock(() => new Date(at.getTime() + 7 * DAY), () => activate(...b))).toMatchObject(invalid);
  });

  test("nobody but an admin: not a station operator, not a voter, not an anonymous caller", async () => {
    const batch_id = (await issue({ search: "K001" })).body.data.batch_id;
    const before = await snapshot();
    for (const [role, cookie] of Object.entries({ ...cookies, ANONYMOUS: null })) {
      if (role === "ADMIN" || role === "SUPER_ADMIN") continue;
      const status = role === "ANONYMOUS" ? 401 : 403;
      for (const r of [await issue(undefined, E, cookie), await revoke({ batch_id }, E, cookie), await revoke({ batch_id, confirm_count: 1 }, E, cookie), await api(cookie, "GET", path())]) {
        expect({ role, status: r.status }).toEqual({ role, status });
      }
    }
    expect(await snapshot()).toEqual(before);
    expect((await issue(undefined, E, cookies.SUPER_ADMIN)).status).toBe(201);
    const foreign = await api(admin, "POST", path(), {}, { origin: "https://evil.example" });
    expect(foreign).toMatchObject({ status: 403, body: { code: "ORIGIN_NOT_ALLOWED" } });
  });

  test("a body that is not understood changes nothing: a misspelt filter never means everyone", async () => {
    const batch_id = (await issue({ search: "K001" })).body.data.batch_id;
    const before = await snapshot();
    const bad = [{ filter: { facultycode: "FT" } }, { search: "K001" }, { filter: { voter_type: "DOSEN" } }, { filter: { cohort_year: "2022" } }, { filter: { cohort_year: 22 } }, { filter: { tps_id: 0 } }, { filter: [] }, { filter: { search: "a\u0000" } },
      { filter: { search: " " } }, { filter: { search: "" } }, { filter: { search: null } }, { filter: { voter_type: "" } }, { filter: { faculty_code: "\t" } }, { filter: { cohort_year: null } }, { filter: { tps_id: null } }, { filter: null }, { filter: {}, count_only: "true" }, { count_only: null }];
    for (const body of bad) expect((await api(admin, "POST", path(), body)).status, JSON.stringify(body)).toBe(400);
    const badRevoke = [...bad, {}, { batch_id, filter: {} }, { batch_id: "1" }, { batch_id, confirm_count: -1 }, { batch_id, confirm_count: "1" }, { batch_id, confirmcount: 1 }];
    for (const body of badRevoke) expect((await revoke(body)).status, JSON.stringify(body)).toBe(400);
    expect(await snapshot()).toEqual(before);
  });

  test("a code comes with the voter's present name, though the account still has the old one", async () => {
    await enrol(E, "K001,Nama Baru,,,2022,,,");
    expect((await query("SELECT full_name FROM user_accounts WHERE username = 'K001'")).rows).toEqual([{ full_name: "Žoë Ünal" }]);
    const bulk = await issue({ search: "K001" });
    expect(bulk.body.data.codes).toMatchObject([{ identifier: "K001", name: "Nama Baru" }]);
    expect((await api(admin, "POST", `/admin/voters/${bulk.body.data.codes[0].voter_id}/reset-code`)).body.data).toMatchObject({ identifier: "K001", name: "Nama Baru" });
  });

  test("a voter on two rolls: the other election's code is skipped, named in the count, and revoked with the filter", async () => {
    const other = await issue({ search: "K001" });
    try {
      await enrol(1, "K001,Žoë Ünal,,,2022,,,", "K010,Hanya Satu,,,2022,,,");
      const mine = await issue({ search: "K0" }, 1);
      expect(mine.body.data).toMatchObject({ issued: 1, codes: [{ identifier: "K010" }], skipped: { ...none, live_code: 1 }, skipped_other_elections: 1 });
      // Within its own election the code is not foreign.
      expect((await issue({ search: "K001" })).body.data).toMatchObject({ issued: 0, skipped: { live_code: 1 }, skipped_other_elections: 0 });
      expect((await revoke({ filter: { search: "K0" } }, 1)).body.data).toEqual({ count: 2, other_elections: 1, revoked: false });
      expect((await revoke({ filter: { search: "K0" }, confirm_count: 2 }, 1)).body.data).toEqual({ count: 2, other_elections: 1, revoked: true });
      expect((await audits("account.code.revoke"))[0]).toMatchObject({ entity_id: "1", metadata: { election_id: 1, count: 2, other_elections: 1 } });
      expect(await activate("K001", codesOf(other).get("K001")!)).toMatchObject(invalid);
    } finally {
      await query("DELETE FROM voter_status WHERE election_id = 1 AND voter_id IN (SELECT id FROM voters WHERE nim LIKE 'K%')");
      await query("DELETE FROM election_voters WHERE election_id = 1 AND nim LIKE 'K%'");
    }
  });

  test("a voter's account that becomes an admin's or an operator's, or another voter's, loses its live codes", async () => {
    const live = async (nim: string) => (await query<{ n: number }>("SELECT count(*) AS n FROM account_tokens t JOIN user_accounts a ON a.id = t.account_id WHERE a.username = $1 AND t.used_at IS NULL AND t.revoked_at IS NULL", [nim])).rows[0].n;
    const patch = async (nim: string, body: object) => {
      const [a] = (await query<{ id: number }>("SELECT id FROM user_accounts WHERE username = $1", [nim])).rows;
      const r = await api(admin, "PATCH", `/admin/users/${a.id}`, body);
      expect(r.status, r.text).toBe(200);
    };
    const r = await issue();
    // An edit that leaves the role alone, or names the present one, keeps the code.
    await patch("K001", { full_name: "Lain", role: "STUDENT" });
    expect(await live("K001")).toBe(1);
    await patch("K001", { role: "ADMIN" });
    expect(await activate("K001", codesOf(r).get("K001")!)).toMatchObject(invalid);
    expect(await audits("user.update")).toMatchObject([{ metadata: { fields: ["full_name", "role"] } }, { metadata: { fields: ["role"], codes_revoked: 1 } }]);
    await patch("K003", { role: "TPS_OPERATOR" });
    expect(await activate("K003", codesOf(r).get("K003")!)).toMatchObject(invalid);
    // A reset code too.
    expect((await activate("K002", codesOf(r).get("K002")!)).status).toBe(200);
    const [k002] = (await query<{ voter_id: number }>("SELECT voter_id FROM user_accounts WHERE username = 'K002'")).rows;
    const reset = await api(admin, "POST", `/admin/voters/${k002.voter_id}/reset-code`);
    await patch("K002", { voter_id: 5 });
    expect(await activate("K002", reset.body.data.code)).toMatchObject(invalid);
  });

  test("the count before issuing leaves out who cannot get a code, and issues nothing", async () => {
    const [k002] = (await query<{ id: number }>("SELECT id FROM election_voters WHERE election_id = $1 AND nim = 'K002'", [E])).rows;
    expect((await api(admin, "POST", `/admin/elections/${E}/voters/${k002.id}/blacklist`, {})).status).toBe(200);
    const before = await snapshot();
    expect(await api(admin, "POST", path(), { count_only: true })).toMatchObject({ status: 200, body: { data: { count: 2, skipped: { ...none, inactive: 1 } } } });
    expect(await snapshot()).toEqual(before);
    expect((await issue()).body.data.issued).toBe(2);
  });

  test("a failure after the codes are written leaves none behind", async () => {
    await query(`CREATE FUNCTION refuse_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action = 'account.code.issue' THEN RAISE EXCEPTION 'planted'; END IF; RETURN NEW; END $$`);
    await query("CREATE TRIGGER refuse_audit BEFORE INSERT ON admin_audit_log FOR EACH ROW EXECUTE FUNCTION refuse_audit()");
    try {
      const r = await issue();
      expect(r.status).toBe(500);
      expect((await query("SELECT 1 FROM account_tokens")).rows).toEqual([]);
    } finally {
      await query("DROP TRIGGER refuse_audit ON admin_audit_log");
      await query("DROP FUNCTION refuse_audit()");
    }
  });

  test("a batch larger than one piece of the stream arrives whole", async () => {
    await query(
      `WITH v AS (INSERT INTO voters (nim, name, voter_type) SELECT 'K9' || i, 'Nama "' || i, 'STUDENT' FROM generate_series(1, 1200) i RETURNING id, nim, name),
            e AS (INSERT INTO election_voters (election_id, voter_id, nim) SELECT ${E}, id, nim FROM v), s AS (INSERT INTO voter_status (election_id, voter_id) SELECT ${E}, id FROM v)
       INSERT INTO user_accounts (username, full_name, role, voter_id) SELECT nim, name, 'STUDENT', id FROM v`,
    );
    const r = await issue();
    expect(r.body.data.issued).toBe(1203);
    expect(new Set(codesOf(r).values()).size).toBe(1203);
  });
});

describe.skipIf(testDb().engine === "pglite")("at the same moment (Docker)", () => {
  let observer: Client;
  beforeAll(async () => void (observer = await connect()));
  afterAll(() => observer?.end());

  test("two issuances: each voter gets one code, whichever statement the first is stopped after", async () => {
    let reached = 0;
    for (let k = 1; k < 20; k++) {
      await query("DELETE FROM account_tokens");
      const first = pausedAfter(k, () => issueActivationCodes(E, NO_FILTER, actor));
      const r = await interleave(observer, first.operation, () => issueActivationCodes(E, NO_FILTER, actor));
      expect([r.first.status, r.second.status]).toEqual(["fulfilled", "fulfilled"]);
      type Issued = Awaited<ReturnType<typeof issueActivationCodes>>;
      const both = [r.first, r.second].map((o) => (o as PromiseFulfilledResult<Issued>).value);
      expect(both.map((b) => b.codes.length).sort()).toEqual([0, 3]);
      expect(both.map((b) => b.skipped.live_code).sort()).toEqual([0, 3]);
      expect((await query("SELECT count(*) AS n FROM account_tokens")).rows).toEqual([{ n: 3 }]);
      if (!first.reached()) break;
      reached = k;
    }
    expect(reached).toBeGreaterThan(4);
  });

  test("an account promoted after the voters were read gets no code", async () => {
    const { updateUser } = await import("@/server/adminuser");
    const [a] = (await query<{ id: number }>("SELECT id FROM user_accounts WHERE username = 'K001'")).rows;
    const reading = pausedAfter(2, () => issueActivationCodes(E, NO_FILTER, actor));
    const r = await interleave(observer, reading.operation, () => updateUser(a.id, { role: "ADMIN" }, actor));
    expect(r).toMatchObject({ first: { status: "fulfilled", value: { skipped: { ...none, no_account: 1 } } }, second: { status: "fulfilled" } });
    expect((await query("SELECT 1 FROM account_tokens WHERE account_id = $1", [a.id])).rows).toEqual([]);
    expect((await query("SELECT count(*) AS n FROM account_tokens")).rows).toEqual([{ n: 2 }]);
  });

  test("a revocation and an activation: one of them wins, and neither deadlocks", async () => {
    let reached = 0;
    for (let k = 1; k < 20; k++) {
      await query("DELETE FROM account_tokens");
      await query("DELETE FROM auth_throttle");
      await query("UPDATE user_accounts SET password_hash = NULL, activated_at = NULL WHERE username = 'K001'");
      const { batchId, codes } = await issueActivationCodes(E, NO_FILTER, actor);
      const code = codes.find((c) => c.identifier === "K001")!.code;
      const first = pausedAfter(k, () => revokeActivationCodes(E, { batchId: batchId! }, 3, actor));
      const r = await interleave(observer, first.operation, () => activate("K001", code));
      const used = (r.second as PromiseFulfilledResult<Answer>).value.status === 200;
      expect(r.first.status).toBe(used ? "rejected" : "fulfilled");
      if (used) expect((r.first as PromiseRejectedResult).reason).toMatchObject({ code: "COUNT_CHANGED" });
      expect((await query("SELECT count(*) AS n FROM account_tokens WHERE used_at IS NOT NULL")).rows).toEqual([{ n: used ? 1 : 0 }]);
      if (!first.reached()) break;
      reached = k;
    }
    expect(reached).toBeGreaterThan(4);
  });
});
