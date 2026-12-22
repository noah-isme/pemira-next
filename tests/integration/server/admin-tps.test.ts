/**
 * Admin stations, operators, users and monitoring (plan step 27). The station rules of docs/tps-flow.md run
 * under their `tps.rule.*` names.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";

const BASE = "http://localhost/api/v1";
const OPEN = TARGET_SEED.openElectionId;
/** Seeded election 2 is in registration: its voting has not opened. */
const NOT_OPEN = 2;
const cookies: Record<string, string> = {};

async function call(method: string, pathname: string, opts: { as?: string; cookie?: string; json?: unknown } = {}) {
  const headers = new Headers({ origin: "http://localhost" });
  const cookie = opts.cookie ?? (opts.as === "ANONYMOUS" ? undefined : cookies[opts.as ?? "ADMIN"]);
  if (cookie) headers.set("cookie", cookie);
  if (opts.json !== undefined) headers.set("content-type", "application/json");
  return dispatch(`${BASE}${pathname}`, { method, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : undefined });
}

async function sql<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const c = await connect();
  try {
    return (await c.query(text, params)).rows as R[];
  } finally {
    await c.end();
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- response bodies are inspected field by field
type Json = any;
const json = async (r: Response, status = 200): Promise<Json> => {
  const body = await r.text();
  expect(r.status, body).toBe(status);
  return body ? JSON.parse(body) : null;
};

let seq = 0;
async function station(election: number): Promise<{ id: number; code: string }> {
  const code = `T-${++seq}`;
  return json(await call("POST", "/admin/tps", { json: { election_id: election, code, name: `Stasiun ${seq}`, location: "Aula" } }), 201);
}
const print = async (id: number): Promise<string> => (await json(await call("GET", `/admin/tps/${id}/qr/print`))).qr_payload;

beforeAll(async () => {
  await loadTargetSeed();
  for (const [role, a] of Object.entries(TARGET_SEED.accounts)) cookies[role] = await sessionCookie(a.id);
});

describe(`station QR and deletion on ${testDb().engine}`, () => {
  test("tps.rule.station-qr-rotate-revokes-old", async () => {
    const { resolveStationQr } = await import("@/server/tps/station-qr");
    const s = await station(OPEN);
    await json(await call("POST", `/admin/tps/${s.id}/qr/rotate`));
    const old = await print(s.id);
    expect(old).toMatch(new RegExp(`^PEMIRA\\|S1\\|${s.code}\\|[A-Z2-7]{26}$`));
    const match = await resolveStationQr(old);
    expect(match).toMatchObject({ tps_id: s.id, election_id: OPEN });
    // A row already pending on the old QR.
    await sql(
      `INSERT INTO tps_checkins (election_id, tps_id, qr_id, voter_id, status, source, expires_at)
       VALUES ($1, $2, $3, 1, 'PENDING', 'VOTER_SCAN', now() + interval '10 minutes')`,
      [OPEN, s.id, match.qr_id],
    );

    await json(await call("POST", `/admin/tps/${s.id}/qr/rotate`));
    await expect(resolveStationQr(old)).rejects.toMatchObject({ status: 400, code: "QR_REVOKED" });
    const fresh = await print(s.id);
    expect(fresh).not.toBe(old);
    await expect(resolveStationQr(fresh)).resolves.toMatchObject({ tps_id: s.id });
    expect(await sql("SELECT status::text AS status, qr_id::int AS qr_id FROM tps_checkins WHERE tps_id = $1", [s.id])).toEqual([
      { status: "PENDING", qr_id: match.qr_id },
    ]);
    expect(await sql("SELECT count(*)::int AS n FROM tps_qr WHERE tps_id = $1 AND is_active", [s.id])).toEqual([{ n: 1 }]);
    await expect(resolveStationQr(`PEMIRA|S1|${s.code}|${"A".repeat(26)}`)).rejects.toMatchObject({ code: "QR_INVALID" });
    await expect(resolveStationQr("PEMIRA|V1|1|1|1|x")).rejects.toMatchObject({ code: "QR_WRONG_KIND" });
    await expect(resolveStationQr("pemira://tps-checkin?t=x")).rejects.toMatchObject({ code: "QR_INVALID" });
  });

  test("tps.rule.station-qr-secret-admin-only", async () => {
    const s = await station(OPEN);
    const rotated = await json(await call("POST", `/admin/tps/${s.id}/qr/rotate`));
    const payload = await print(s.id);
    const secret = payload.split("|")[3];
    expect(rotated.active_qr).toEqual({ id: expect.any(Number), created_at: expect.any(String), is_active: true, token_hint: secret.slice(-4) });

    for (const p of [`/admin/tps?election_id=${OPEN}`, `/admin/tps/${s.id}`, `/admin/tps/${s.id}/qr`, `/admin/tps/${s.id}/allocation`, `/admin/tps/${s.id}/activity`]) {
      expect(JSON.stringify(await json(await call("GET", p))), p).not.toContain(secret);
    }
    for (const as of ["TPS_OPERATOR", "STUDENT"]) {
      expect((await call("GET", `/admin/tps/${s.id}/qr/print`, { as })).status).toBe(403);
      expect((await call("POST", `/admin/tps/${s.id}/qr/rotate`, { as })).status).toBe(403);
    }
    expect((await call("GET", `/admin/tps/${s.id}/qr/print`, { as: "ANONYMOUS" })).status).toBe(401);
    expect((await call("GET", `/admin/tps/${s.id}/qr/print`, { as: "SUPER_ADMIN" })).status).toBe(200);
    const audit = await sql<{ action: string; metadata: unknown }>(
      "SELECT action, metadata FROM admin_audit_log WHERE entity_type = 'tps' AND entity_id = $1 AND action LIKE 'tps.qr.%' ORDER BY id",
      [String(s.id)],
    );
    expect(audit.map((a) => a.action)).toEqual(["tps.qr.rotate", "tps.qr.print", "tps.qr.print"]);
    expect(JSON.stringify(audit)).not.toContain(secret);
  });

  test("tps.rule.station-delete-and-duplicate", async () => {
    const refused = async (id: number, why: RegExp) => {
      const body = await json(await call("DELETE", `/admin/tps/${id}`), 409);
      expect(body.code).toBe("TPS_LOCKED");
      expect(body.message).toMatch(why);
      expect(await sql("SELECT 1 FROM tps WHERE id = $1", [id])).toHaveLength(1);
    };

    // Duplicate code, on create and on update.
    const a = await station(NOT_OPEN);
    const b = await station(NOT_OPEN);
    const dup = await json(await call("POST", "/admin/tps", { json: { election_id: NOT_OPEN, code: a.code, name: "x", location: "y" } }), 409);
    expect(dup.code).toBe("TPS_CODE_DUPLICATE");
    expect((await call("PUT", `/admin/tps/${b.id}`, { json: { code: a.code } })).status).toBe(409);

    // Unreferenced, voting not opened: deleted.
    expect((await call("DELETE", `/admin/tps/${b.id}`)).status).toBe(204);
    expect((await call("DELETE", `/admin/tps/${b.id}`)).status).toBe(404);

    // A check-in refers to it (any state).
    await sql("INSERT INTO election_voters (election_id, voter_id, nim) SELECT $1, id, nim FROM voters WHERE id = 1", [NOT_OPEN]);
    await sql(
      `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at, ended_at)
       VALUES ($1, $2, 1, 'EXPIRED', 'OPERATOR_MANUAL', now(), now())`,
      [NOT_OPEN, a.id],
    );
    await refused(a.id, /check-in/);

    // A vote refers to it.
    const c = await station(NOT_OPEN);
    const [candidate] = await sql<{ id: number }>("INSERT INTO candidates (election_id, number, name) VALUES ($1, 90, 'Uji') RETURNING id", [NOT_OPEN]);
    await sql("INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at) VALUES ($1, $2, $3, 'TPS', $4, $5)", [
      NOT_OPEN,
      candidate.id,
      `bl_${"0".repeat(31)}1`,
      c.id,
      "2026-01-01T17:00:00Z",
    ]);
    await refused(c.id, /suara/);

    // Voting of its election has opened.
    const d = await station(OPEN);
    await refused(d.id, /dibuka/);
  });

  test("request validation and operator scope of the station paths", async () => {
    const s = await station(NOT_OPEN);
    expect((await call("PUT", `/admin/tps/${s.id}`, { json: { open_time: "25:00" } })).status).toBe(422);
    expect((await call("PUT", `/admin/tps/${s.id}`, { json: { code: "A|B" } })).status).toBe(422);
    expect((await call("POST", "/admin/tps", { json: { election_id: 999, code: "Z", name: "z", location: "z" } })).status).toBe(404);
    expect((await json(await call("GET", `/admin/elections/${OPEN}/tps/${s.id}/operators`), 404)).code).toBe("TPS_NOT_FOUND");
    expect((await call("GET", `/admin/elections/${OPEN}/tps/${s.id}/allocation`)).status).toBe(404);

    // The frontend-less, election-free operator paths.
    const op = await json(await call("POST", `/admin/tps/${s.id}/operators`, { json: { username: "op.satu", password: "fixture-pass-1" } }), 201);
    expect(op).toEqual({ user_id: expect.any(Number), username: "op.satu", name: "op.satu", email: "" });
    expect(await json(await call("GET", `/admin/tps/${s.id}/operators`))).toEqual([op]);
    const [stored] = await sql<{ password_hash: string; activated_at: Date | null }>("SELECT password_hash, activated_at FROM user_accounts WHERE id = $1", [op.user_id]);
    expect(stored.password_hash).toMatch(/^\$scrypt\$/);
    expect(stored.activated_at).not.toBeNull();
    expect((await call("DELETE", `/admin/tps/${s.id}/operators/${op.user_id}`)).status).toBe(204);
    // An operator of another station is not removable through this one.
    expect((await call("DELETE", `/admin/tps/${s.id}/operators/${TARGET_SEED.accounts.TPS_OPERATOR.id}`)).status).toBe(404);
  });
});

describe("admin users", () => {
  const list = async (q: string): Promise<string[]> =>
    ((await json(await call("GET", `/admin/users?${q}`))).data.items ?? []).map((u: { username: string }) => u.username).sort();

  test("every filter the frontend sends: search, role, active, page, limit", async () => {
    expect(await list("search=ADMIN.FIX&page=1&limit=1000")).toEqual(["admin.fixture", "superadmin.fixture"]);
    expect(await list("search=operator1%40example")).toEqual(["operator.tps1"]);
    expect(await list("search=Dosen+Contoh&role=LECTURER&active=true")).toEqual(["9000000001"]);
    expect(await list("search=Dosen+Contoh&active=false")).toEqual([]);
    expect(await list("role=NOBODY")).toEqual([]);
    const page = (await json(await call("GET", "/admin/users?page=2&limit=3"))).data;
    const [{ n }] = await sql<{ n: number }>("SELECT count(*)::int AS n FROM user_accounts");
    expect(page).toMatchObject({ page: 2, limit: 3, total_items: n, total_pages: Math.ceil(n / 3) });
    expect(page.items).toHaveLength(3);
    expect((await json(await call("GET", "/admin/users?limit=1000"))).data.limit).toBe(100);
    expect(JSON.stringify(page)).not.toMatch(/password|\$scrypt/);
  });

  test("a voter's password and account are never created or set by an admin", async () => {
    const voter = TARGET_SEED.accounts.STUDENT.id;
    const before = await sql("SELECT password_hash FROM user_accounts WHERE id = $1", [voter]);
    expect((await json(await call("POST", `/admin/users/${voter}/reset-password`, { json: { new_password: "fixture-new-1" } }), 409)).code).toBe("VOTER_ACCOUNT");
    expect(await sql("SELECT password_hash FROM user_accounts WHERE id = $1", [voter])).toEqual(before);
    const base = { username: "x.voter", email: "x@example.test", full_name: "X", password: "fixture-new-1" };
    expect((await call("POST", "/admin/users", { json: { ...base, role: "STUDENT" } })).status).toBe(400);
    expect((await call("POST", "/admin/users", { json: { ...base, role: "ADMIN", voter_id: 5 } })).status).toBe(400);
  });

  test("reset and deactivation revoke the account's sessions; the acting admin keeps their own", async () => {
    const created = (
      await json(
        await call("POST", "/admin/users", { json: { username: "panitia.sesi", email: "s@example.test", full_name: "S", role: "ADMIN", password: "fixture-new-1" } }),
        201,
      )
    ).data;
    const theirs = await sessionCookie(created.id).catch(() => "");
    expect((await call("GET", "/admin/users", { cookie: theirs })).status).toBe(200);
    await json(await call("POST", `/admin/users/${created.id}/reset-password`, { json: { new_password: "fixture-new-2" } }));
    expect((await call("GET", "/admin/users", { cookie: theirs })).status).toBe(401);
    const again = await sessionCookie(created.id);
    await json(await call("POST", `/admin/users/${created.id}/deactivate`));
    await json(await call("POST", `/admin/users/${created.id}/activate`));
    expect((await call("GET", "/admin/users", { cookie: again })).status).toBe(401);
    const me = TARGET_SEED.accounts.ADMIN.id;
    await json(await call("POST", `/admin/users/${me}/reset-password`, { json: { new_password: "fixture-new-3" } }));
    expect((await call("GET", "/admin/users")).status).toBe(200);
  });

  test("admin only", async () => {
    for (const [method, p] of [
      ["GET", "/admin/users"],
      ["POST", "/admin/users"],
      ["PATCH", "/admin/users/1"],
      ["DELETE", "/admin/users/1"],
      ["POST", "/admin/users/1/reset-password"],
      ["POST", "/admin/users/1/activate"],
      ["POST", "/admin/users/1/deactivate"],
      ["GET", `/admin/monitoring/live-count/${OPEN}`],
      ["GET", `/admin/tps`],
      ["POST", `/admin/tps`],
      ["DELETE", `/admin/tps/1`],
    ] as const) {
      expect((await call(method, p, { as: "ANONYMOUS" })).status, p).toBe(401);
      for (const as of ["TPS_OPERATOR", "STUDENT"]) expect((await call(method, p, { as })).status, `${as} ${method} ${p}`).toBe(403);
    }
  });
});

describe("monitoring", () => {
  test("turnout and activity from voter-side rows; no query pairs votes with them", async () => {
    await sql(
      `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at)
       VALUES ($1, 2, 3, 'PENDING', 'VOTER_SCAN', now() - interval '1 minute'), ($1, 2, 4, 'PENDING', 'VOTER_SCAN', now() + interval '5 minutes')`,
      [OPEN],
    );
    await sql("UPDATE voter_status SET has_voted = true, voting_method = 'TPS', tps_id = 2, voted_at = now() WHERE election_id = $1 AND voter_id = 6", [OPEN]);
    const data = (await json(await call("GET", `/admin/monitoring/live-count/${OPEN}`))).data;
    expect(data.total_votes).toBe(1);
    expect(data.candidate_votes).toEqual({});
    expect(data.tps_stats.find((t: { tps_id: number }) => t.tps_id === 2)).toMatchObject({
      total_votes: 1,
      total_checkins: 2,
      pending_checkins: 1,
      approved_checkins: 0,
      last_activity_at: expect.any(String),
    });
    const allocation = (await json(await call("GET", `/admin/elections/${OPEN}/tps/2/allocation`))).data;
    expect(allocation).toMatchObject({ total_tps_voters: 3, voted: 1, not_voted: 2 });
    const activity = (await json(await call("GET", `/admin/elections/${OPEN}/tps/2/activity`))).data;
    expect(activity).toMatchObject({ voted: 1, not_voted: 2, timeline: [{ checkins: 2, approved: 0, voted: 0 }] });

    // The only statement of these modules that reads `votes` reads nothing else (the station deletion refusal).
    const root = path.resolve(__dirname, "../../../src/server");
    const reading = ["tps/admin.ts", "tps/station-qr.ts", "monitoring/index.ts", "adminuser/index.ts"].flatMap((f) =>
      [...fs.readFileSync(path.join(root, f), "utf8").matchAll(/["`]([^"`]*\b(?:FROM|JOIN)\s+votes\b[^"`]*)["`]/g)].map((m) => m[1]),
    );
    expect(reading).toEqual(["SELECT 1 FROM votes WHERE election_id = $1 AND tps_id = $2 LIMIT 1"]);
  });
});
