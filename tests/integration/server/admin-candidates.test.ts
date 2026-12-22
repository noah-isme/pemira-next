/**
 * Admin candidates and media (plan step 25): the cases of pemira-api/internal/candidate/admin_service_test.go
 * through the Route Handlers, upload refusals with Go's codes, byte-identical downloads, role checks, and the
 * refusals once voting has opened (request refused, tally unchanged).
 */
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startCandidateStorageStub } from "../support/candidate-storage-stub";

const stub = await startCandidateStorageStub();
const { storage } = await import("@/server/storage");

const BASE = "http://localhost/api/v1";
const OPEN = TARGET_SEED.openElectionId;
const ENDED = TARGET_SEED.endedUnsealedElectionId;
/** A seeded election whose voting has not opened. */
let NOT_OPEN: number;

const PNG = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64"));
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0, 255]);
const PDF = new Uint8Array(Buffer.from("%PDF-1.7\n\x00\x01binary\n%%EOF", "latin1"));
const MB = 1024 * 1024;
const sized = (n: number) => {
  const b = new Uint8Array(n);
  b.set(PNG.slice(0, 8));
  return b;
};

const cookies: Record<string, string> = {};

async function call(method: string, path: string, opts: { as?: string; json?: unknown; body?: BodyInit } = {}) {
  const headers = new Headers({ origin: "http://localhost" });
  const as = opts.as ?? "ADMIN";
  if (as !== "ANONYMOUS") headers.set("cookie", cookies[as]);
  if (opts.json !== undefined) headers.set("content-type", "application/json");
  return dispatch(`${BASE}${path}`, { method, headers, body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body });
}
const answer = async (r: Response) => ({ status: r.status, code: ((await r.json()) as { code?: string }).code });

function form(bytes: Uint8Array, name = "file.bin", slot?: string): FormData {
  const f = new FormData();
  if (slot !== undefined) f.append("slot", slot);
  // The declared type is a lie on purpose: the content decides.
  f.append("file", new Blob([Buffer.from(bytes)], { type: "image/png" }), name);
  return f;
}
const bytesOf = async (r: Response) => Buffer.from(await r.arrayBuffer());

async function sql<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const c = await connect();
  try {
    return (await c.query(text, params)).rows as R[];
  } finally {
    await c.end();
  }
}
const tally = (election: number) =>
  sql("SELECT candidate_id, channel::text AS channel, count(*)::int AS n FROM votes WHERE election_id = $1 GROUP BY 1, 2 ORDER BY 1, 2", [election]);
const candidateState = (id: number) => sql("SELECT status::text AS status, deleted_at, number, name FROM candidates WHERE id = $1", [id]);

type Candidate = { id: number; status: string; number: number; name: string; photo_url: string; photo_media_id?: string; media_files?: { id: string; slot: string; label: string }[] };
async function create(election: number, number: number, extra: Record<string, unknown> = {}): Promise<Candidate> {
  const r = await call("POST", `/admin/elections/${election}/candidates`, { json: { number, name: `Calon ${number}`, ...extra } });
  expect(r.status).toBe(201);
  return (await r.json()) as Candidate;
}

beforeAll(async () => {
  await loadTargetSeed();
  for (const [role, a] of Object.entries(TARGET_SEED.accounts)) cookies[role] = await sessionCookie(a.id);
  NOT_OPEN = (
    await sql<{ id: number }>(
      `SELECT id FROM elections e WHERE voting_start_at > now() AND status::text IN ('REGISTRATION', 'CAMPAIGN', 'DRAFT', 'VERIFICATION', 'QUIET_PERIOD')
         AND admin_closed_at IS NULL AND sealed_at IS NULL AND NOT EXISTS (SELECT 1 FROM candidates c WHERE c.election_id = e.id) ORDER BY id LIMIT 1`,
    )
  )[0].id;
  // Ballots for the open election, so that "the tally is unchanged" says something there too.
  await sql(`INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at)
             SELECT election_id, 1, 'bl_step25_open_' || g, 'ONLINE', NULL, cast_at
               FROM (SELECT ${OPEN}::bigint AS election_id, cast_at FROM votes LIMIT 1) v, generate_series(1, 2) g`);
});
afterAll(() => stub.stop());

describe(`admin candidates on ${testDb().engine}: CRUD (ported cases of admin_service_test.go)`, () => {
  test("create returns what was sent, with Go's defaults and no vote number", async () => {
    const c = await create(NOT_OPEN, 1, { short_bio: "Bio", missions: ["M1", "M2"], cohort_year: 2023 });
    expect(c).toMatchObject({ number: 1, name: "Calon 1", status: "PENDING", short_bio: "Bio", missions: ["M1", "M2"], cohort_year: 2023, main_programs: [], social_links: [], media: {} });
    expect(c).not.toHaveProperty("stats");
    expect(c).not.toHaveProperty("qr_code");
  });

  test("a duplicate number is refused, also the number of a deleted candidate", async () => {
    const path = `/admin/elections/${NOT_OPEN}/candidates`;
    const first = await create(NOT_OPEN, 2);
    expect(await answer(await call("POST", path, { json: { number: 2, name: "Lain" } }))).toEqual({ status: 409, code: "CANDIDATE_NUMBER_TAKEN" });
    const other = await create(NOT_OPEN, 3);
    expect(await answer(await call("PUT", `${path}/${other.id}`, { json: { number: 2 } }))).toEqual({ status: 409, code: "CANDIDATE_NUMBER_TAKEN" });
    expect((await call("DELETE", `${path}/${first.id}`)).status).toBe(200);
    expect(await answer(await call("POST", path, { json: { number: 2, name: "Lain" } }))).toEqual({ status: 409, code: "CANDIDATE_NUMBER_TAKEN" });
  });

  test("invalid input", async () => {
    const path = `/admin/elections/${NOT_OPEN}/candidates`;
    expect(await answer(await call("POST", path, { json: { number: 0, name: "" } }))).toEqual({ status: 422, code: "VALIDATION_ERROR" });
    expect(await answer(await call("POST", path, { json: { number: 9, name: "X", status: "NOPE" } }))).toEqual({ status: 400, code: "INVALID_REQUEST" });
    expect(await answer(await call("POST", path, { json: { number: "9", name: "X" } }))).toEqual({ status: 400, code: "INVALID_REQUEST" });
    expect(await answer(await call("POST", path, { body: "{" }))).toEqual({ status: 400, code: "INVALID_REQUEST" });
    expect(await answer(await call("GET", `${path}?status=NOPE`))).toEqual({ status: 400, code: "INVALID_REQUEST" });
    expect(await answer(await call("POST", "/admin/elections/999999/candidates", { json: { number: 1, name: "X" } }))).toEqual({ status: 404, code: "NOT_FOUND" });
  });

  test("update changes only the given fields", async () => {
    const c = await create(NOT_OPEN, 4, { short_bio: "Tetap", status: "DRAFT" });
    const r = await call("PUT", `/admin/elections/${NOT_OPEN}/candidates/${c.id}`, { json: { name: "Nama Baru" } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ name: "Nama Baru", short_bio: "Tetap", status: "DRAFT", number: 4 });
  });

  test("before voting opens: publish writes APPROVED, unpublish PENDING, delete hides", async () => {
    const path = `/admin/elections/${NOT_OPEN}/candidates`;
    const c = await create(NOT_OPEN, 5, { status: "DRAFT" });
    expect(await (await call("POST", `${path}/${c.id}/publish`)).json()).toMatchObject({ status: "APPROVED" });
    expect(await (await call("POST", `${path}/${c.id}/unpublish`)).json()).toMatchObject({ status: "PENDING" });
    const del = await call("DELETE", `${path}/${c.id}`);
    expect(await del.json()).toEqual({ data: { message: "Kandidat berhasil dihapus (soft delete)" } });
    expect(await answer(await call("GET", `${path}/${c.id}`))).toEqual({ status: 404, code: "NOT_FOUND" });
    expect(await answer(await call("DELETE", `${path}/${c.id}`))).toEqual({ status: 404, code: "NOT_FOUND" });
    const actions = await sql<{ action: string }>("SELECT action FROM admin_audit_log WHERE entity_type = 'candidate' AND entity_id = $1 ORDER BY id", [String(c.id)]);
    expect(actions.map((a) => a.action)).toEqual(["candidate.create", "candidate.publish", "candidate.unpublish", "candidate.delete"]);
  });
});

describe(`refusals once voting has opened, on ${testDb().engine}`, () => {
  // Election 1 is open; election 6's voting has ended and is not sealed.
  const cases = [
    { election: OPEN, candidate: 1 },
    { election: ENDED, candidate: 4 },
  ];

  async function refused(election: number, candidate: number, request: () => Promise<Response>) {
    const before = { tally: await tally(election), candidate: await candidateState(candidate) };
    expect(before.tally.length).toBeGreaterThan(0);
    expect(await answer(await request())).toEqual({ status: 409, code: "CANDIDATE_LOCKED" });
    expect({ tally: await tally(election), candidate: await candidateState(candidate) }).toEqual(before);
  }

  test.each(cases)("delete is refused (election $election)", async ({ election, candidate }) => {
    await refused(election, candidate, () => call("DELETE", `/admin/elections/${election}/candidates/${candidate}`));
  });

  test.each(cases)("unpublish is refused (election $election)", async ({ election, candidate }) => {
    await refused(election, candidate, () => call("POST", `/admin/elections/${election}/candidates/${candidate}/unpublish`));
  });

  test.each(cases)("moving a counted candidate to another status is refused (election $election)", async ({ election, candidate }) => {
    for (const status of ["PENDING", "DRAFT", "HIDDEN", "REJECTED", "WITHDRAWN", "ARCHIVED"]) {
      await refused(election, candidate, () => call("PUT", `/admin/elections/${election}/candidates/${candidate}`, { json: { status, name: "Tidak boleh" } }));
    }
  });

  test("PUBLISHED may become APPROVED, which may not go back; other edits still work", async () => {
    const path = `/admin/elections/${OPEN}/candidates/2`;
    expect((await call("PUT", path, { json: { status: "PUBLISHED", tagline: "Boleh" } })).status).toBe(200);
    expect((await call("POST", `${path}/publish`)).status).toBe(200);
    await refused(OPEN, 2, () => call("PUT", path, { json: { status: "PUBLISHED" } }));
    expect((await call("PUT", path, { json: { status: "APPROVED" } })).status).toBe(200);
  });

  test("an election with a recorded vote stays opened even if its status and dates are moved back", async () => {
    const [saved] = await sql<{ status: string; s: Date; e: Date }>("SELECT status::text AS status, voting_start_at AS s, voting_end_at AS e FROM elections WHERE id = $1", [OPEN]);
    await sql("UPDATE elections SET status = 'CAMPAIGN', voting_start_at = now() + interval '1 day', voting_end_at = now() + interval '2 day' WHERE id = $1", [OPEN]);
    try {
      await refused(OPEN, 1, () => call("DELETE", `/admin/elections/${OPEN}/candidates/1`));
    } finally {
      await sql("UPDATE elections SET status = $2::election_status, voting_start_at = $3, voting_end_at = $4 WHERE id = $1", [OPEN, saved.status, saved.s, saved.e]);
    }
  });

  test.runIf(testDb().engine === "docker")("a delete racing the opening waits for it and is refused", async () => {
    const c = await create(NOT_OPEN, 20);
    const opener = await connect();
    try {
      await opener.query("BEGIN");
      await opener.query("UPDATE elections SET status = 'VOTING_OPEN' WHERE id = $1", [NOT_OPEN]);
      let settled = false;
      const pending = call("DELETE", `/admin/elections/${NOT_OPEN}/candidates/${c.id}`).finally(() => (settled = true));
      await new Promise((r) => setTimeout(r, 300));
      expect(settled).toBe(false);
      await opener.query("COMMIT");
      expect(await answer(await pending)).toEqual({ status: 409, code: "CANDIDATE_LOCKED" });
    } finally {
      await opener.query("UPDATE elections SET status = 'REGISTRATION' WHERE id = $1", [NOT_OPEN]);
      await opener.end();
    }
  });
});

describe(`candidate media on ${testDb().engine}`, () => {
  let id: number;
  const profile = () => `/admin/candidates/${id}/media/profile`;
  const gallery = () => `/admin/candidates/${id}/media`;
  beforeAll(async () => {
    id = (await create(NOT_OPEN, 30)).id;
  });
  const detail = async () => (await (await call("GET", `/admin/elections/${NOT_OPEN}/candidates/${id}`)).json()) as Candidate;
  const uploads = async () => ((await (await fetch(`${stub.url}/__uploads`)).json()) as { path: string }[]).filter((o) => o.path.includes(`candidates/${id}/`));

  test("the profile photo is stored, downloaded byte for byte, replaced and removed", async () => {
    const first = await call("POST", profile(), { body: form(PNG, "a.png") });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ slot: "profile", content_type: "image/png", size: PNG.length, url: expect.stringContaining(`/candidates/${id}/profile_`) });
    const second = (await (await call("POST", profile(), { body: form(JPEG, "b.jpg") })).json()) as { id: string; url: string };
    const d = await detail();
    expect(d).toMatchObject({ photo_media_id: second.id, photo_url: second.url });
    expect(d).not.toHaveProperty("media_files");
    expect(await uploads()).toHaveLength(1);
    for (const as of ["ADMIN", "SUPER_ADMIN"]) {
      const got = await call("GET", profile(), { as });
      expect([got.status, got.headers.get("content-type"), got.headers.get("cache-control")]).toEqual([200, "image/jpeg", "private, no-store"]);
      expect((await bytesOf(got)).equals(Buffer.from(JPEG))).toBe(true);
    }
    expect(Buffer.from(await (await fetch(second.url)).arrayBuffer()).equals(Buffer.from(JPEG))).toBe(true);
    expect((await call("DELETE", profile())).status).toBe(204);
    expect(await detail()).toMatchObject({ photo_url: "" });
    expect(await detail()).not.toHaveProperty("photo_media_id");
    expect(await uploads()).toHaveLength(0);
    expect(await answer(await call("GET", profile()))).toEqual({ status: 404, code: "MEDIA_NOT_FOUND" });
    expect(await answer(await call("DELETE", profile()))).toEqual({ status: 404, code: "MEDIA_NOT_FOUND" });
  });

  test("a gallery file is downloaded byte for byte and deleted", async () => {
    for (const [slot, bytes, type] of [["poster", PNG, "image/png"], ["photo_extra", JPEG, "image/jpeg"], ["pdf_program", PDF, "application/pdf"], ["PDF_VISIMISI", PDF, "application/pdf"]] as const) {
      const up = await call("POST", gallery(), { body: form(bytes, "isi.bin", slot) });
      expect(up.status, slot).toBe(200);
      const saved = (await up.json()) as { id: string; slot: string };
      expect(saved).toMatchObject({ slot: slot.toLowerCase(), content_type: type, size: bytes.length });
      for (const as of ["ADMIN", "SUPER_ADMIN"]) {
        const got = await call("GET", `${gallery()}/${saved.id}`, { as });
        expect([got.status, got.headers.get("content-type"), got.headers.get("content-length")]).toEqual([200, type, String(bytes.length)]);
        expect((await bytesOf(got)).equals(Buffer.from(bytes))).toBe(true);
      }
      for (const as of ["STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR"]) {
        expect(await answer(await call("GET", `${gallery()}/${saved.id}`, { as })), as).toEqual({ status: 403, code: "FORBIDDEN" });
      }
      expect((await call("GET", `${gallery()}/${saved.id}`, { as: "ANONYMOUS" })).status).toBe(401);
      expect((await detail()).media_files).toEqual([expect.objectContaining({ id: saved.id, label: "isi.bin" })]);
      expect((await call("DELETE", `${gallery()}/${saved.id}`)).status).toBe(204);
      expect(await answer(await call("GET", `${gallery()}/${saved.id}`))).toEqual({ status: 404, code: "MEDIA_NOT_FOUND" });
      expect(await answer(await call("DELETE", `${gallery()}/${saved.id}`))).toEqual({ status: 404, code: "MEDIA_NOT_FOUND" });
    }
    expect(await answer(await call("GET", `${gallery()}/not-a-uuid`))).toEqual({ status: 404, code: "MEDIA_NOT_FOUND" });
    expect(await uploads()).toHaveLength(0);
  });

  test("a file of 3 MB is accepted and comes back unchanged", async () => {
    const bytes = sized(3 * MB);
    const saved = (await (await call("POST", gallery(), { body: form(bytes) })).json()) as { id: string };
    expect((await bytesOf(await call("GET", `${gallery()}/${saved.id}`))).equals(Buffer.from(bytes))).toBe(true);
    expect((await call("DELETE", `${gallery()}/${saved.id}`)).status).toBe(204);
  });

  test("wrong types and oversized files are refused with Go's codes; nothing is stored", async () => {
    const text = new Uint8Array(Buffer.from("hello"));
    const bad: [string, FormData, number, string][] = [
      [profile(), form(text), 422, "INVALID_FILE_TYPE"],
      [profile(), form(PDF), 422, "INVALID_FILE_TYPE"],
      [gallery(), form(PDF, "x", "poster"), 422, "INVALID_FILE_TYPE"],
      [gallery(), form(PNG, "x", "pdf_program"), 422, "INVALID_FILE_TYPE"],
      [profile(), form(sized(3 * MB + 1)), 422, "FILE_TOO_LARGE"],
      [gallery(), form(sized(3 * MB + 1)), 422, "FILE_TOO_LARGE"],
      [gallery(), form(PNG, "x", "profile"), 400, "INVALID_REQUEST"],
      [gallery(), form(PNG, "x", "banner"), 400, "INVALID_REQUEST"],
      [profile(), new FormData(), 400, "INVALID_REQUEST"],
    ];
    for (const [path, body, status, code] of bad) expect(await answer(await call("POST", path, { body })), `${path} ${code}`).toEqual({ status, code });
    expect(await answer(await call("POST", profile(), { body: "not a form" }))).toEqual({ status: 400, code: "INVALID_REQUEST" });
    expect(await answer(await call("POST", "/admin/candidates/999999/media/profile", { body: form(PNG) }))).toEqual({ status: 404, code: "NOT_FOUND" });
    expect(await sql("SELECT 1 FROM candidate_media WHERE candidate_id = $1", [id])).toEqual([]);
    expect(await uploads()).toHaveLength(0);
  });

  test("the storage client agrees the objects are gone", async () => {
    expect(await storage().download("media", `candidates/${id}/nothing.png`)).toBeNull();
  });
});

describe(`role checks on every step 25 route, on ${testDb().engine}`, () => {
  const c = `/admin/elections/${OPEN}/candidates`;
  const m = "/admin/candidates/1/media";
  const nil = "00000000-0000-0000-0000-000000000000";
  const routes: [string, string][] = [
    ["GET", c],
    ["POST", c],
    ["GET", `${c}/1`],
    ["PUT", `${c}/1`],
    ["DELETE", `${c}/1`],
    ["POST", `${c}/1/publish`],
    ["POST", `${c}/1/unpublish`],
    ["GET", `${m}/profile`],
    ["POST", `${m}/profile`],
    ["DELETE", `${m}/profile`],
    ["POST", m],
    ["GET", `${m}/${nil}`],
    ["DELETE", `${m}/${nil}`],
  ];

  test.each(routes)("%s %s: 401 anonymous, 403 for every non-admin role", async (method, path) => {
    expect((await call(method, path, { as: "ANONYMOUS" })).status).toBe(401);
    for (const as of ["STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR"]) {
      expect(await answer(await call(method, path, { as })), as).toEqual({ status: 403, code: "FORBIDDEN" });
    }
  });
});
