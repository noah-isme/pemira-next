/**
 * Admin elections, phases, settings and branding (plan step 24): role checks, the status write contract
 * (register DEV-E1..E3), audit rows, the sealed case, and logos in Storage (BIW-2, BIW-3).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { dispatch } from "../support/dispatch";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";

const { query, sqlState } = await import("@/server/db");
const { withClock } = await import("@/server/clock");

const OPEN = TARGET_SEED.openElectionId;
const ENDED = TARGET_SEED.endedUnsealedElectionId;
const DAY = 86_400_000;
let stub: Awaited<ReturnType<typeof startStorageStub>>;
let admin: string;

type Res = { status: number; location: string | null; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any -- asserted per test
async function call(method: string, path: string, body?: unknown, cookie: string | null = admin): Promise<Res> {
  const form = body instanceof FormData;
  const res = await dispatch(`http://localhost/api/v1${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), origin: "http://localhost", ...(body !== undefined && !form ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, location: res.headers.get("location"), body: text ? JSON.parse(text) : null };
}

const election = async (id: number) => (await query("SELECT *, status::text AS status FROM elections WHERE id = $1", [id])).rows[0];
const action = (id: number, name: string) => call("POST", `/admin/elections/${id}/actions/${name}`);
const code = (r: Res) => [r.status, r.body?.code];

/** Go's SetVotingStatus UPDATE, which leaves admin_closed_at as it is. */
const GO_SET_VOTING_STATUS = "UPDATE elections SET status = 'VOTING_OPEN', updated_at = now() WHERE id = $1";

const phases = (e: Record<string, Date | null>, voting?: [Date, Date]) => {
  const keys = [
    ["REGISTRATION", "registration"],
    ["VERIFICATION", "verification"],
    ["CAMPAIGN", "campaign"],
    ["QUIET_PERIOD", "quiet"],
    ["VOTING", "voting"],
    ["RECAP", "recap"],
  ] as const;
  const [vs, ve] = voting ?? [e.voting_start_at!, e.voting_end_at!];
  // Non-overlapping windows around the voting window.
  return {
    phases: keys.map(([key], i) => {
      const before = i < 4 ? [new Date(vs.getTime() - (4 - i) * DAY), new Date(vs.getTime() - (3 - i) * DAY)] : null;
      const [start_at, end_at] = before ?? (i === 4 ? [vs, ve] : [ve, new Date(ve.getTime() + DAY)]);
      return { key, start_at, end_at };
    }),
  };
};

const logo = (bytes: Uint8Array<ArrayBuffer>) => {
  const f = new FormData();
  f.append("file", new Blob([bytes], { type: "image/png" }), "logo.png");
  return f;
};
const PNG = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

beforeAll(async () => {
  stub = await startStorageStub();
});
afterAll(() => stub?.stop());
/** The seed is a plain INSERT script: empty the schema first (TRUNCATE also gets past the sealing triggers). */
async function reset() {
  const { rows } = await query<{ t: string }>(
    "SELECT quote_ident(tablename) AS t FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'pemira_schema_migrations'",
  );
  await query(`TRUNCATE ${rows.map((r) => r.t).join(", ")} RESTART IDENTITY CASCADE`);
  await loadTargetSeed();
}
beforeEach(async () => {
  await reset();
  admin = await sessionCookie(TARGET_SEED.accounts.ADMIN.id);
});

describe(`admin elections on ${testDb().engine}`, () => {
  const ROUTES: [string, string][] = [
    ["GET", "/admin/elections"],
    ["POST", "/admin/elections"],
    ["GET", "/admin/elections/1"],
    ["PUT", "/admin/elections/1"],
    ["PATCH", "/admin/elections/1"],
    ["POST", "/admin/elections/1/actions/open-voting"],
    ["POST", "/admin/elections/1/actions/close-voting"],
    ["POST", "/admin/elections/1/actions/archive"],
    ["POST", "/admin/elections/1/actions/seal"],
    ["GET", "/admin/elections/1/seal"],
    ["GET", "/admin/elections/1/phases"],
    ["PUT", "/admin/elections/1/phases"],
    ["GET", "/admin/elections/1/settings"],
    ["GET", "/admin/elections/1/settings/mode"],
    ["PUT", "/admin/elections/1/settings/mode"],
    ["GET", "/admin/elections/1/summary"],
    ["GET", "/admin/elections/1/branding"],
    ["GET", "/admin/elections/1/branding/logo/primary"],
    ["POST", "/admin/elections/1/branding/logo/primary"],
    ["DELETE", "/admin/elections/1/branding/logo/primary"],
    ["GET", "/admin/settings"],
    ["GET", "/admin/settings/active-election"],
    ["PUT", "/admin/settings/active-election"],
  ];

  test("every route: 401 without a session, 403 for a student and for a TPS operator", async () => {
    const student = await sessionCookie(TARGET_SEED.accounts.STUDENT.id);
    const operator = await sessionCookie(TARGET_SEED.accounts.TPS_OPERATOR.id);
    for (const [method, path] of ROUTES) {
      expect([method, path, ...code(await call(method, path, undefined, null))]).toEqual([method, path, 401, "UNAUTHORIZED"]);
      for (const cookie of [student, operator]) {
        expect([method, path, ...code(await call(method, path, undefined, cookie))]).toEqual([method, path, 403, "FORBIDDEN"]);
      }
    }
  });

  /** Closed by an admin, not sealed: what a close leaves behind when its seal fails. */
  const closedUnsealed = () => query("UPDATE elections SET status = 'VOTING_CLOSED', current_phase = 'RECAP', admin_closed_at = now() WHERE id = $1", [OPEN]);

  test("close seals and expires open check-ins; archive needs the seal; the invalid states and the audit rows", async () => {
    await query(
      `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at, approved_at)
       VALUES (1, 1, 3, 'PENDING', 'VOTER_SCAN', now() + interval '5 minutes', NULL), (1, 2, 4, 'APPROVED', 'OPERATOR_SCAN', now() + interval '5 minutes', now())`,
    );
    const before = await election(OPEN);
    const closed = await action(OPEN, "close-voting");
    const row = await election(OPEN);
    expect(closed.body).toEqual({
      success: true,
      data: { id: OPEN, status: "VOTING_CLOSED", current_phase: "RECAP", seal: { state: "SEALED", sealed_at: row.sealed_at.toISOString() } },
    });
    expect(row.admin_closed_at).toBeInstanceOf(Date);
    expect(row.voting_end_at).toEqual(before.voting_end_at);
    expect((await query("SELECT status::text AS status, ended_at IS NOT NULL AS ended FROM tps_checkins ORDER BY id")).rows).toEqual([
      { status: "EXPIRED", ended: true },
      { status: "EXPIRED", ended: true },
    ]);
    const current = (await call("GET", "/elections/current", undefined, null)).body;
    expect(current.data ?? current).toMatchObject({ id: OPEN, status: "VOTING_CLOSED" });
    expect((current.data ?? current).current_phase).not.toBe("VOTING");
    expect(code(await action(OPEN, "close-voting"))).toEqual([409, "ELECTION_SEALED"]);
    expect(code(await action(OPEN, "open-voting"))).toEqual([409, "ELECTION_SEALED"]);

    expect((await action(OPEN, "archive")).body.data).toEqual({ id: OPEN, status: "ARCHIVED" });
    expect((await election(OPEN)).admin_closed_at).toBeInstanceOf(Date);
    expect(code(await action(OPEN, "archive"))).toEqual([400, "ELECTION_ALREADY_ARCHIVED"]);
    expect(code(await action(OPEN, "open-voting"))).toEqual([409, "ELECTION_SEALED"]);
    expect(code(await call("PATCH", `/admin/elections/${OPEN}`, { name: "x" }))).toEqual([400, "ELECTION_ARCHIVED"]);
    expect(code(await action(999, "open-voting"))).toEqual([404, "ELECTION_NOT_FOUND"]);

    const audit = (await query("SELECT action, entity_id, actor_account_id, metadata FROM admin_audit_log ORDER BY id")).rows;
    expect(audit.map((a) => a.action)).toEqual(["election.close_voting", "election.seal", "election.archive"]);
    expect(audit[0]).toMatchObject({
      entity_id: String(OPEN),
      actor_account_id: TARGET_SEED.accounts.ADMIN.id,
      metadata: { from: "VOTING_OPEN", to: "VOTING_CLOSED", expired_checkins: 2 },
    });
    expect(audit[1]).toMatchObject({ entity_id: String(OPEN), actor_account_id: TARGET_SEED.accounts.ADMIN.id, metadata: { trigger: "close" } });
  });

  test("a closed election that is not sealed: reopened with admin_closed_at cleared, not archived", async () => {
    await closedUnsealed();
    expect(code(await action(OPEN, "close-voting"))).toEqual([400, "ELECTION_ALREADY_CLOSED"]);
    expect(code(await action(OPEN, "archive"))).toEqual([409, "ELECTION_NOT_SEALED"]);
    // Go's UPDATE would hit the check (a 500 there); the port clears the column in the same statement.
    await expect(query(GO_SET_VOTING_STATUS, [OPEN]).catch((e) => Promise.reject(sqlState(e)))).rejects.toBe("23514");
    const reopened = await action(OPEN, "open-voting");
    expect(reopened.status).toBe(200);
    expect(reopened.body.data).toMatchObject({ status: "VOTING_OPEN", current_phase: "VOTING" });
    expect((await election(OPEN)).admin_closed_at).toBeNull();
    expect(code(await action(OPEN, "open-voting"))).toEqual([400, "ELECTION_ALREADY_OPENED"]);
    expect(code(await action(OPEN, "archive"))).toEqual([400, "ELECTION_NOT_CLOSABLE"]);
  });

  test("an election made in the app opens by its schedule, and the button then says it is open (DEV-E6)", async () => {
    const created = await call("POST", "/admin/elections", { year: 2031, name: "Pemilu Baru", slug: "pemilu-baru", online_enabled: true, tps_enabled: true });
    expect(created.status).toBe(201);
    const id = Number((created.body.data ?? created.body).id);
    const [start, end] = [new Date(Date.now() + 300_000), new Date(Date.now() + 600_000)]; // within the session's 15 minutes
    expect((await call("PUT", `/admin/elections/${id}/phases`, phases({}, [start, end]))).status).toBe(200);
    const shown = async (at: Date) => (await withClock(at, () => call("GET", `/admin/elections/${id}/settings`))).body.election.status;

    expect(await shown(new Date(start.getTime() - 1))).toBe("DRAFT");
    expect(code(await withClock(new Date(start.getTime() - 1), () => action(id, "open-voting")))).toEqual([400, "ELECTION_NOT_IN_VOTING_PHASE"]);
    expect(await shown(start)).toBe("VOTING_OPEN");
    expect((await election(id)).status).toBe("VOTING_OPEN");
    expect(code(await withClock(start, () => action(id, "open-voting")))).toEqual([400, "ELECTION_ALREADY_OPENED"]);
    expect(await shown(end)).toBe("VOTING_CLOSED");
  });

  test("the button opens it too, when nothing has read the election since its start", async () => {
    await query("UPDATE elections SET status = 'DRAFT', voting_start_at = now() - interval '1 minute' WHERE id = $1", [OPEN]);
    expect((await action(OPEN, "open-voting")).body.data).toMatchObject({ status: "VOTING_OPEN" });
  });

  test("two concurrent closes: one closes, the other is refused", async () => {
    const results = await Promise.all([action(OPEN, "close-voting"), action(OPEN, "close-voting")]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  test("extending voting of an admin-closed election clears admin_closed_at; a shorter window keeps it (DEV-E3)", async () => {
    await closedUnsealed();
    const e = await election(OPEN);
    const shorter = new Date(e.voting_end_at.getTime() - 60_000);
    expect((await call("PUT", `/admin/elections/${OPEN}/phases`, phases(e, [e.voting_start_at, shorter]))).status).toBe(200);
    expect((await election(OPEN)).admin_closed_at).not.toBeNull();
    const longer = new Date(e.voting_end_at.getTime() + DAY);
    expect((await call("PUT", `/admin/elections/${OPEN}/phases`, phases(e, [e.voting_start_at, longer]))).status).toBe(200);
    // An admin had closed it, so an admin opens it.
    expect(await election(OPEN)).toMatchObject({ admin_closed_at: null, status: "VOTING_CLOSED" });

    await query("UPDATE elections SET admin_closed_at = now() WHERE id = $1", [OPEN]);
    expect((await call("PUT", `/admin/elections/${OPEN}`, { voting_end_at: new Date(longer.getTime() + DAY) })).status).toBe(200);
    expect((await election(OPEN)).admin_closed_at).toBeNull();
    expect((await query("SELECT action, actor_account_id, metadata FROM admin_audit_log ORDER BY id")).rows).toEqual([
      { action: "election.shorten_voting", actor_account_id: TARGET_SEED.accounts.ADMIN.id, metadata: { from: e.voting_end_at.toISOString(), to: shorter.toISOString(), reopened: false } },
      { action: "election.extend_voting", actor_account_id: TARGET_SEED.accounts.ADMIN.id, metadata: { from: shorter.toISOString(), to: longer.toISOString(), reopened: false } },
      { action: "election.extend_voting", actor_account_id: TARGET_SEED.accounts.ADMIN.id, metadata: { from: longer.toISOString(), to: new Date(longer.getTime() + DAY).toISOString(), reopened: false } },
    ]);
  });

  test("a sealed election: 409 for open, close and any change of its window or status; never 500", async () => {
    await query("UPDATE elections SET status = 'VOTING_CLOSED', sealed_at = now() WHERE id = $1", [ENDED]);
    const e = await election(ENDED);
    const moved = new Date(e.voting_end_at.getTime() + DAY);

    // A sealed phase edit as Go writes it raises P0001 (a 500 there).
    await expect(query("UPDATE elections SET voting_end_at = $2 WHERE id = $1", [ENDED, moved]).catch((x) => Promise.reject(sqlState(x)))).rejects.toBe("P0001");

    expect(code(await action(ENDED, "open-voting"))).toEqual([409, "ELECTION_SEALED"]);
    expect(code(await action(ENDED, "close-voting"))).toEqual([409, "ELECTION_SEALED"]);
    expect(code(await call("PUT", `/admin/elections/${ENDED}/phases`, phases(e, [e.voting_start_at, moved])))).toEqual([409, "ELECTION_SEALED"]);
    for (const method of ["PUT", "PATCH"]) {
      expect(code(await call(method, `/admin/elections/${ENDED}`, { voting_end_at: moved }))).toEqual([409, "ELECTION_SEALED"]);
      expect(code(await call(method, `/admin/elections/${ENDED}`, { status: "VOTING_OPEN" }))).toEqual([409, "ELECTION_SEALED"]);
    }
    expect((await call("PATCH", `/admin/elections/${ENDED}`, { name: "Nama baru" })).status).toBe(200);
    expect(await election(ENDED)).toMatchObject({ voting_end_at: e.voting_end_at, status: "VOTING_CLOSED" });
    expect((await action(ENDED, "archive")).status).toBe(200);
  });

  test("create: no mode is 422 (BIW-2), a duplicate slug 409, and bad bodies are refused", async () => {
    const base = { year: 2027, name: "Uji", slug: "uji", online_enabled: true };
    expect(code(await call("POST", "/admin/elections", { ...base, online_enabled: false }))).toEqual([422, "VALIDATION_ERROR"]);
    expect((await call("POST", "/admin/elections", base)).status).toBe(201);
    expect(code(await call("POST", "/admin/elections", base))).toEqual([409, "CONFLICT"]);
    expect(code(await call("POST", "/admin/elections", { ...base, year: "2027" }))).toEqual([400, "VALIDATION_ERROR"]);
    expect(code(await call("POST", "/admin/elections", { ...base, year: 1e12 }))).toEqual([422, "VALIDATION_ERROR"]);
    expect(code(await call("PUT", `/admin/elections/${OPEN}`, { voting_end_at: "2026-02-30T00:00:00Z" }))).toEqual([400, "VALIDATION_ERROR"]);
    expect(code(await call("GET", "/admin/elections/abc"))).toEqual([400, "VALIDATION_ERROR"]);
  });

  test("logos live in Storage: upload, redirect to identical bytes, replace and delete remove the object (BIW-3)", async () => {
    const path = `/admin/elections/${OPEN}/branding/logo/primary`;

    const first = await call("POST", path, logo(PNG));
    expect(first.body).toMatchObject({ content_type: "image/png", size: PNG.length });
    const row = (await query<{ storage_path: string }>("SELECT storage_path FROM branding_files WHERE id = $1", [first.body.id])).rows[0];
    expect(row.storage_path).toBe(`${OPEN}/primary/${first.body.id}.png`);
    const got = await call("GET", path);
    expect(got.status).toBe(302);
    expect(Buffer.from(await (await fetch(got.location!)).arrayBuffer())).toEqual(Buffer.from(PNG));
    expect((await call("GET", `/admin/elections/${OPEN}/branding`)).body).toMatchObject({ primary_logo_id: first.body.id, updated_by: { id: TARGET_SEED.accounts.ADMIN.id } });

    const second = await call("POST", path, logo(JPEG));
    expect(second.body.content_type).toBe("image/jpeg");
    expect((await query("SELECT id FROM branding_files")).rows).toEqual([{ id: second.body.id }]);
    expect((await fetch(got.location!)).ok).toBe(false);

    const removed = await call("DELETE", path);
    expect(removed.body).toMatchObject({ primary_logo_id: null, secondary_logo_id: null });
    expect(code(await call("GET", path))).toEqual([404, "BRANDING_LOGO_NOT_FOUND"]);
    expect((await query("SELECT id FROM branding_files")).rows).toEqual([]);

    expect(code(await call("POST", path, logo(new Uint8Array(2 * 1024 * 1024 + 1))))).toEqual([422, "FILE_TOO_LARGE"]);
    expect(code(await call("POST", path, logo(Uint8Array.from(Buffer.from("not an image")))))).toEqual([422, "INVALID_FILE_TYPE"]);
    expect(code(await call("POST", path, new FormData()))).toEqual([400, "VALIDATION_ERROR"]);
    expect(code(await call("POST", "/admin/elections/999/branding/logo/primary", logo(PNG)))).toEqual([404, "ELECTION_NOT_FOUND"]);
  });

  test("the active election is changed and read back", async () => {
    expect((await call("PUT", "/admin/settings/active-election", { election_id: ENDED })).status).toBe(200);
    expect((await call("GET", "/admin/settings")).body).toEqual({ active_election_id: ENDED, default_election_id: 1 });
    expect(code(await call("PUT", "/admin/settings/active-election", { election_id: "2" }))).toEqual([400, "VALIDATION_ERROR"]);
    await query("DELETE FROM app_settings WHERE key = 'active_election_id'");
    expect((await call("PUT", "/admin/settings/active-election", { election_id: 2 })).status).toBe(200);
    expect((await call("GET", "/admin/settings/active-election")).body).toEqual({ active_election_id: 2 });
  });
});
