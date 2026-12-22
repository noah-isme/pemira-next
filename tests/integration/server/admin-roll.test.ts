/** Voter roll management (plan step 26): enrolment, edit, blacklist, deletion, their locks and audit rows. */
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { interleave, untilWaiting } from "../support/concurrency";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api, cast, checkin, resetVotes, tally } from "../support/voting";
import { buildVoterUpdate, mapDptItems, toDptEditForm, type DptEditForm } from "../../../src/services/adminDpt";

const OPEN = 1;
/** Seeded election 2 is in registration: its voting has not opened. */
const NOT_OPEN = 2;
const actor = { accountId: 1, sessionId: 1, requestId: "test" };
const cookies: Record<string, string> = {};
const roll = (e: number) => `/admin/elections/${e}/voters`;
const admin = (method: string, path: string, body?: unknown) => api(cookies.ADMIN, method, path, body);

async function sql<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const { query } = await import("@/server/db");
  return (await query<R & Record<string, unknown>>(text, params)).rows as R[];
}
const enrolment = async (voterId: number, election = OPEN) =>
  (await sql<{ id: number }>("SELECT id FROM election_voters WHERE election_id = $1 AND voter_id = $2", [election, voterId]))[0].id;

let seq = 0;
async function add(election: number, more: Record<string, unknown> = {}) {
  const nim = `26${String(++seq).padStart(6, "0")}`;
  const r = await admin("POST", roll(election), { nim, name: `Pemilih ${seq}`, voter_type: "STUDENT", ...more });
  expect(r.status, r.text).toBe(200);
  return { nim, voterId: r.body.data.voter_id as number, id: r.body.data.election_voter_id as number, data: r.body.data };
}

beforeAll(async () => {
  await loadTargetSeed();
  for (const [role, a] of Object.entries(TARGET_SEED.accounts)) cookies[role] = await sessionCookie(a.id);
});

describe(`adding a voter on ${testDb().engine}`, () => {
  test.each([
    ["STUDENT", "students", "nim", { faculty_name: "Fakultas Contoh Teknik", study_program_name: "Teknik Contoh Informatika", semester: 3 }],
    ["LECTURER", "lecturers", "nidn", { faculty_name: "Fakultas Contoh Ekonomi" }],
    ["STAFF", "staff_members", "nip", { faculty_name: "Biro Contoh Umum" }],
  ])("a %s gets every row enrolVoter defines, and an account that cannot sign in", async (type, table, key, more) => {
    const v = await add(NOT_OPEN, { voter_type: type, email: `${type.toLowerCase()}@example.test`, ...more });
    expect(v.data).toMatchObject({ created_voter: true, created_election_voter: true, status: "PENDING", voting_method: "ONLINE" });
    const link = { STUDENT: "student_id", LECTURER: "lecturer_id", STAFF: "staff_id" }[type]!;
    const [row] = await sql(
      `SELECT v.name, v.faculty_code, v.${link} IS NOT NULL AND v.${link} = i.id AS linked, num_nonnulls(v.student_id, v.lecturer_id, v.staff_id) AS links,
              i.name AS identity_name, ev.status::text AS status, vs.is_eligible, vs.has_voted,
              a.username, a.role::text AS role, a.password_hash, a.activated_at, a.is_active
         FROM voters v JOIN ${table} i ON i.${key} = v.nim JOIN election_voters ev ON ev.voter_id = v.id
         JOIN voter_status vs ON vs.voter_id = v.id AND vs.election_id = ev.election_id JOIN user_accounts a ON a.voter_id = v.id WHERE v.id = $1`,
      [v.voterId],
    );
    expect(row).toEqual({
      name: `Pemilih ${seq}`, faculty_code: { STUDENT: "FT", LECTURER: "FEB", STAFF: "BAU" }[type], linked: true, links: 1, identity_name: `Pemilih ${seq}`,
      status: "PENDING", is_eligible: true, has_voted: false, username: v.nim, role: type, password_hash: null, activated_at: null, is_active: true,
    });
    const login = await api(null, "POST", "/auth/login", { username: v.nim, password: "" });
    expect(login.status).toBeGreaterThanOrEqual(400);
    expect(await sql("SELECT action, metadata->>'election_id' AS e, actor_account_id FROM admin_audit_log WHERE entity_type = 'voter' AND entity_id = $1", [String(v.voterId)])).toEqual([
      { action: "voter.enrol", e: String(NOT_OPEN), actor_account_id: 1 },
    ]);
  });

  test("a profile edit of an added voter reaches the identity row through the triggers", async () => {
    const student = await add(NOT_OPEN);
    const { updateProfile } = await import("@/server/voter/profile");
    const none = { email: null, phone: null, photo_url: null, faculty_code: null, study_program_code: null, cohort_year: null, class_label: null };
    await updateProfile(student.voterId, { ...none, faculty_code: "FEB", study_program_code: "MJ", cohort_year: 2021, class_label: "C" });
    expect(await sql("SELECT faculty_code, program_code, cohort_year, class_label FROM students WHERE nim = $1", [student.nim])).toEqual([
      { faculty_code: "FEB", program_code: "MJ", cohort_year: 2021, class_label: "C" },
    ]);
    const lecturer = await add(NOT_OPEN, { voter_type: "LECTURER" });
    await updateProfile(lecturer.voterId, { ...none, faculty_code: "FT", class_label: "Lektor" });
    expect(await sql("SELECT faculty_code, position FROM lecturers WHERE nidn = $1", [lecturer.nim])).toEqual([{ faculty_code: "FT", position: "Lektor" }]);
    const staff = await add(NOT_OPEN, { voter_type: "STAFF" });
    await updateProfile(staff.voterId, { ...none, faculty_code: "BAU", class_label: "Kepala" });
    expect(await sql("SELECT unit_code, position FROM staff_members WHERE nip = $1", [staff.nim])).toEqual([{ unit_code: "BAU", position: "Kepala" }]);
  });

  test("adding again overwrites only what is given; a second election reuses the voter and account", async () => {
    const v = await add(NOT_OPEN, { email: "tetap@example.test", status: "VERIFIED", voting_method: "TPS" });
    const again = await admin("POST", roll(NOT_OPEN), { nim: v.nim, name: "Nama Baru", email: "" });
    expect(again.body.data).toMatchObject({ voter_id: v.voterId, election_voter_id: v.id, status: "VERIFIED", voting_method: "TPS", created_voter: false, created_election_voter: false });
    const second = await admin("POST", roll(OPEN), { nim: v.nim, name: "Nama Baru" });
    expect(second.body.data).toMatchObject({ voter_id: v.voterId, created_voter: false, created_election_voter: true });
    expect(await sql("SELECT v.name, v.email, a.full_name FROM voters v JOIN user_accounts a ON a.voter_id = v.id WHERE v.id = $1", [v.voterId])).toEqual([
      { name: "Nama Baru", email: "tetap@example.test", full_name: "Nama Baru" },
    ]);
  });

  test("POST without a type keeps the type of an enrolled voter; a new one is a student", async () => {
    const v = await add(NOT_OPEN, { voter_type: "LECTURER" });
    expect((await admin("POST", roll(NOT_OPEN), { nim: v.nim, name: "Tetap Dosen", semester: 3 })).status).toBe(200);
    const read = "SELECT v.voter_type, v.cohort_year, a.role::text AS role FROM voters v JOIN user_accounts a ON a.voter_id = v.id WHERE v.id = $1";
    expect(await sql(read, [v.voterId])).toEqual([{ voter_type: "LECTURER", cohort_year: null, role: "LECTURER" }]);
    const fresh = await add(NOT_OPEN, { voter_type: undefined });
    expect(await sql(read, [fresh.voterId])).toMatchObject([{ voter_type: "STUDENT", role: "STUDENT" }]);
  });

  test("refusals write nothing", async () => {
    const before = await sql("SELECT (SELECT count(*) FROM voters) AS v, (SELECT count(*) FROM students) AS s, (SELECT count(*) FROM admin_audit_log) AS a");
    const cases: [Record<string, unknown>, number, string][] = [
      [{ nim: "a b", name: "X" }, 400, "VALIDATION_ERROR"],
      [{ nim: "=1+1", name: "X" }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: " " }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: "X", semester: 21 }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: "X", phone: "1".repeat(21) }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: "X", status: "VOTED" }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: "X", status: "BLOCKED" }, 400, "VALIDATION_ERROR"],
      [{ nim: "77001", name: "X", tps_id: 3 }, 400, "VALIDATION_ERROR"], // a station of election 6
      [{ nim: "admin.fixture", name: "X" }, 409, "DUPLICATE"],
      [{ nim: "77001", name: "X", email: "ADMIN@example.test" }, 409, "DUPLICATE"],
    ];
    for (const [body, status, code] of cases) {
      const r = await admin("POST", roll(OPEN), body);
      expect({ body, status: r.status, code: r.body.code }).toEqual({ body, status, code });
    }
    expect((await admin("POST", roll(9999), { nim: "77001", name: "X" })).status).toBe(404);
    expect(await sql("SELECT (SELECT count(*) FROM voters) AS v, (SELECT count(*) FROM students) AS s, (SELECT count(*) FROM admin_audit_log) AS a")).toEqual(before);
  });

  test("bulk, as the import calls it: existing voters keep their election state and account", async () => {
    const { withTx } = await import("@/server/db");
    const { enrolVoters } = await import("@/server/enrol");
    const { lockElectionKeyShare, lockRoll } = await import("@/server/locks");
    const old = await add(NOT_OPEN, { status: "VERIFIED", voting_method: "TPS" });
    const rows = [
      { nim: old.nim, name: "Diperbarui Impor", voterType: "STAFF" as const, status: "REJECTED" as const },
      ...Array.from({ length: 1200 }, (_, i) => ({ nim: `B${String(i).padStart(6, "0")}`, name: `Massal ${i}`, voterType: "STUDENT" as const })),
    ];
    const run = () =>
      withTx(async (tx) => {
        await lockRoll(tx, NOT_OPEN);
        await lockElectionKeyShare(tx, NOT_OPEN);
        const out = await enrolVoters(tx, NOT_OPEN, rows, { existing: "keep" });
        return { out, levels: new Set(tx.locks.taken.map((t) => t.level)) };
      });
    const first = await run();
    expect(first.out[0]).toMatchObject({ voterId: old.voterId, status: "VERIFIED", votingMethod: "TPS", createdVoter: false, createdAccount: false });
    expect(first.out.filter((r) => r.createdVoter && r.createdEnrolment && r.createdAccount)).toHaveLength(1200);
    expect(first.levels.has("voter_status")).toBe(false);
    expect(await sql("SELECT name, voter_type FROM voters WHERE id = $1", [old.voterId])).toEqual([{ name: "Diperbarui Impor", voter_type: "STUDENT" }]);
    const again = await run();
    expect(again.out.some((r) => r.createdVoter || r.createdEnrolment || r.createdAccount)).toBe(false);
    await expect(withTx((tx) => enrolVoters(tx, NOT_OPEN, rows, { existing: "keep" }))).rejects.toThrow(/roll lock/);
  });
});

describe("reading the roll", () => {
  test("lookup, filters and bad parameters", async () => {
    const hit = await admin("GET", `${roll(OPEN)}/lookup?nim=2000000001`);
    expect(hit.body.data).toMatchObject({ voter: { id: 1, nim: "2000000001", has_account: true }, election_voter: { voter_id: 1, status: "VERIFIED" } });
    expect((await admin("GET", `${roll(NOT_OPEN)}/lookup?nim=2000000001`)).body.data.election_voter).toBeUndefined();
    expect((await admin("GET", `${roll(OPEN)}/lookup`)).body).toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await admin("GET", `${roll(OPEN)}/lookup?nim=nope`)).status).toBe(404);
    const nims = async (q: string) => ((await admin("GET", `${roll(6)}?${q}`)).body.data.items ?? []).map((i: { nim: string }) => i.nim).sort();
    expect(await nims("voter_type=lecturer")).toEqual(["9000000001"]);
    expect(await nims("voting_method=TPS")).toEqual(["8000000001"]);
    expect(await nims("tps_id=3")).toEqual(["8000000001"]);
    expect(await nims("faculty_code=FT&study_program_code=TI&cohort_year=2022")).toEqual(["2000000001"]);
    expect(await nims("status=VOTED")).toHaveLength(3);
    expect(await nims("status=BLOCKED")).toEqual([]);
    expect(await nims("search=%25")).toEqual([]);
    expect(await nims("search=%00contoh")).toHaveLength(3);
    for (const q of ["status=NOPE", "voting_method=POST"]) expect((await admin("GET", `${roll(OPEN)}?${q}`)).body).toMatchObject({ code: "VALIDATION_ERROR", message: "Filter tidak valid" });
    expect((await admin("GET", `${roll(OPEN)}?limit=5000`)).body.data.limit).toBe(100);
    expect((await admin("GET", "/admin/voters?limit=5000")).body.pagination.limit).toBe(100);
    expect((await admin("GET", roll(0))).status).toBe(400);
  });

  test("no handler of the roll answers a non-admin", async () => {
    const calls: [string, string][] = [
      ["GET", roll(OPEN)], ["POST", roll(OPEN)], ["GET", `${roll(OPEN)}/lookup?nim=1`], ["GET", `${roll(OPEN)}/1`], ["PUT", `${roll(OPEN)}/1`], ["PATCH", `${roll(OPEN)}/1`],
      ["DELETE", `${roll(OPEN)}/1`], ["POST", `${roll(OPEN)}/1/blacklist`], ["POST", `${roll(OPEN)}/1/unblacklist`], ["GET", "/admin/voters"],
      ["GET", `${roll(OPEN)}/1/signature`], ["GET", `${roll(OPEN)}/export`], ["GET", `${roll(OPEN)}/signatures/export?tps_id=1`],
    ];
    const audits = "SELECT count(*) AS n FROM admin_audit_log";
    const before = await sql(audits);
    for (const [method, path] of calls) {
      expect((await api(null, method, path, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBe(401);
      for (const role of ["STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR"]) {
        expect((await api(cookies[role], method, path, method === "GET" ? undefined : {})).status, `${role} ${method} ${path}`).toBe(403);
      }
    }
    expect(await sql(audits)).toEqual(before);
  });
});

describe("editing", () => {
  beforeEach(resetVotes);

  test("PATCH with every status the SPA sends", async () => {
    const id = await enrolment(5);
    const patch = (status: string) => admin("PATCH", `${roll(OPEN)}/${id}`, { status });
    for (const status of ["PENDING", "VERIFIED", "REJECTED"]) expect((await patch(status)).body.data).toMatchObject({ status });
    for (const status of ["VOTED", "BLOCKED"]) {
      const r = await patch(status);
      expect(r).toMatchObject({ status: 422, body: { code: "VALIDATION_ERROR", details: { field: "status" } } });
    }
    expect(await sql("SELECT ev.status::text AS status, vs.is_eligible, vs.has_voted FROM election_voters ev JOIN voter_status vs USING (election_id, voter_id) WHERE ev.id = $1", [id])).toEqual([
      { status: "REJECTED", is_eligible: true, has_voted: false },
    ]);
  });

  test("the edit page re-sends the status it was shown: no change, the rest is applied", async () => {
    expect((await cast(cookies.STUDENT, 1)).status).toBe(200);
    const voted = await enrolment(1);
    const r = await admin("PATCH", `${roll(OPEN)}/${voted}`, { status: "VOTED", voting_method: "TPS", voter_type: "STUDENT" });
    expect(r.body.data).toMatchObject({ status: "VERIFIED", voting_method: "TPS" });
    const blocked = await enrolment(5);
    await admin("POST", `${roll(OPEN)}/${blocked}/blacklist`);
    expect((await admin("PATCH", `${roll(OPEN)}/${blocked}`, { status: "BLOCKED", semester: 4 })).body.data).toMatchObject({ status: "BLOCKED", is_blacklisted: true });
    // A stored status neither unblocks nor shows while the voter is blocked.
    expect((await admin("PATCH", `${roll(OPEN)}/${blocked}`, { status: "VERIFIED" })).body.data).toMatchObject({ status: "BLOCKED", is_blacklisted: true });
    expect(await sql("SELECT semester FROM voters WHERE id = 5")).toEqual([{ semester: 4 }]);
  });

  test("names resolve to codes, the identity row and account follow, a changed type moves the identity", async () => {
    const v = await add(NOT_OPEN, { faculty_name: "Fakultas Contoh Teknik", study_program_name: "Teknik Contoh Informatika" });
    const put = await admin("PUT", `${roll(NOT_OPEN)}/${v.id}`, { name: "Siti Ñuraini", faculty_name: "fakultas contoh ekonomi", study_program_name: "Manajemen Contoh" });
    expect(put).toMatchObject({ status: 200, body: { name: "Siti Ñuraini", study_program_name: "Manajemen Contoh" } });
    expect(await sql("SELECT name, faculty_code, program_code FROM students WHERE nim = $1", [v.nim])).toEqual([{ name: "Siti Ñuraini", faculty_code: "FEB", program_code: "MJ" }]);
    expect((await admin("PATCH", `${roll(NOT_OPEN)}/${v.id}`, { voter_type: "LECTURER" })).status).toBe(200);
    expect(
      await sql("SELECT v.voter_type, v.student_id, v.lecturer_id = l.id AS linked, a.role::text AS role, a.lecturer_id = l.id AS account FROM voters v JOIN lecturers l ON l.nidn = v.nim JOIN user_accounts a ON a.voter_id = v.id WHERE v.id = $1", [v.voterId]),
    ).toEqual([{ voter_type: "LECTURER", student_id: null, linked: true, role: "LECTURER", account: true }]);
  });

  test("a voter who voted keeps their data; bad input and unknown voters are refused", async () => {
    await cast(cookies.STUDENT, 1);
    const id = await enrolment(1);
    for (const body of [{ name: "Lain" }, { is_eligible: false }]) {
      expect(await admin("PUT", `${roll(OPEN)}/${id}`, body)).toMatchObject({ status: 403, body: { code: "VOTER_HAS_VOTED" } });
    }
    expect((await admin("PUT", `${roll(OPEN)}/${id}`, { voting_method: "ONLINE" })).status).toBe(200);
    expect(await admin("PUT", `${roll(OPEN)}/${id}`, { voting_method: "POS" })).toMatchObject({ status: 422, body: { code: "INVALID_VOTING_METHOD" } });
    expect(await admin("PATCH", `${roll(OPEN)}/${id}`, { tps_id: 3 })).toMatchObject({ status: 400 });
    expect((await admin("PATCH", `${roll(OPEN)}/99999`, {})).body).toMatchObject({ code: "NOT_FOUND" });
    expect((await admin("PUT", `${roll(OPEN)}/99999`, {})).body).toMatchObject({ code: "VOTER_NOT_FOUND" });
    // An enrolment of another election is not found here.
    expect((await admin("PATCH", `${roll(NOT_OPEN)}/${id}`, {})).status).toBe(404);
  });
});

/** Seeded lecturer 3, staff member 6 and student 1, with every column the identity triggers and the edit page touch. */
const IDENTITY = {
  LECTURER: "SELECT v.faculty_code, v.faculty_name, v.study_program_code, v.study_program_name, i.faculty_code AS i_faculty, i.faculty_name AS i_faculty_name, i.department_code, i.department_name, i.position FROM voters v JOIN lecturers i ON i.id = v.lecturer_id WHERE v.id = 3",
  STAFF: "SELECT v.faculty_code, v.faculty_name, v.study_program_code, v.study_program_name, i.unit_code, i.unit_name, i.position FROM voters v JOIN staff_members i ON i.id = v.staff_id WHERE v.id = 6",
  STUDENT: "SELECT v.faculty_code, v.study_program_code, v.cohort_year, i.faculty_code AS i_faculty, i.program_code, i.cohort_year AS i_cohort, i.class_label FROM voters v JOIN students i ON i.id = v.student_id WHERE v.id = 1",
};
const VOTER_OF = { LECTURER: 3, STAFF: 6, STUDENT: 1 };
const TYPES = ["LECTURER", "STAFF", "STUDENT"] as const;

describe("the edit page's own payload", () => {
  beforeEach(resetVotes);
  /** What the page sends after `change`, from the detail the server answers. */
  const page = async (id: number, change: Partial<DptEditForm>) => {
    const [entry] = mapDptItems([{ ...(await admin("GET", `${roll(OPEN)}/${id}`)).body, election_voter_id: id } as never]);
    const form = toDptEditForm(entry);
    return { form, payload: buildVoterUpdate(form, { ...form, ...change }, entry.statusSuara === "sudah") };
  };
  /** The seeded voter, on the roll of election 1 also when the seed has them elsewhere only. */
  const onRoll = async (type: (typeof TYPES)[number]) => {
    const [v] = await sql<{ nim: string; name: string }>("SELECT nim, name FROM voters WHERE id = $1", [VOTER_OF[type]]);
    return (await admin("POST", roll(OPEN), { nim: v.nim, name: v.name, voter_type: type })).body.data.election_voter_id as number;
  };

  test.each(TYPES)("a %s: an edit of the name leaves unit, codes and identity row as they were", async (type) => {
    const id = await onRoll(type);
    const before = await sql(IDENTITY[type]);
    const [{ name }] = await sql<{ name: string }>("SELECT name FROM voters WHERE id = $1", [VOTER_OF[type]]);
    expect((await page(id, {})).payload).toEqual({});
    const { payload } = await page(id, { nama: `${name} Baru` });
    expect(payload).toEqual({ name: `${name} Baru` });
    expect((await admin("PATCH", `${roll(OPEN)}/${id}`, payload)).status).toBe(200);
    expect(await sql(IDENTITY[type])).toEqual(before);
    expect(await sql("SELECT name FROM voters WHERE id = $1", [VOTER_OF[type]])).toEqual([{ name: `${name} Baru` }]);
    await admin("PATCH", `${roll(OPEN)}/${id}`, { name });
  });

  test.each(["LECTURER", "STAFF"] as const)("a %s: \"-\" in PATCH, PUT and POST means not given", async (type) => {
    const id = await onRoll(type);
    const before = await sql(IDENTITY[type]);
    const [{ nim, name }] = await sql<{ nim: string; name: string }>("SELECT nim, name FROM voters WHERE id = $1", [VOTER_OF[type]]);
    const dashes = { faculty_name: "-", study_program_name: "-" };
    for (const [method, path, body] of [["PATCH", `${roll(OPEN)}/${id}`, { name: "-", ...dashes }], ["PUT", `${roll(OPEN)}/${id}`, dashes], ["POST", roll(OPEN), { nim, name, voter_type: type, ...dashes }]] as const) {
      expect((await admin(method, path, body)).status, method).toBe(200);
    }
    expect(await sql(IDENTITY[type])).toEqual(before);
    expect(await sql("SELECT name FROM voters WHERE id = $1", [VOTER_OF[type]])).toEqual([{ name }]);
  });

  test("the stored status is shown and kept: REJECTED, PENDING, and VERIFIED under a blacklist", async () => {
    const v = await add(OPEN);
    const stored = async () => (await sql<{ status: string }>("SELECT status::text AS status FROM election_voters WHERE id = $1", [v.id]))[0].status;
    for (const status of ["REJECTED", "PENDING", "VERIFIED"] as const) {
      await admin("PATCH", `${roll(OPEN)}/${v.id}`, { status });
      if (status === "VERIFIED") await admin("POST", `${roll(OPEN)}/${v.id}/blacklist`);
      const { form, payload } = await page(v.id, { nama: `Nama ${status}` });
      expect(form.electionVoterStatus).toBe(status === "VERIFIED" ? "BLOCKED" : status);
      expect((await admin("PATCH", `${roll(OPEN)}/${v.id}`, payload)).status).toBe(200);
      expect(await stored()).toBe(status);
    }
  });
});

describe("identity rows under writeVoters", () => {
  test("a changed programme moves the student's row and keeps a class label only that row has", async () => {
    const v = await add(NOT_OPEN, { faculty_name: "Fakultas Contoh Teknik", study_program_name: "Teknik Contoh Informatika" });
    await sql("UPDATE students SET class_label = 'K' WHERE nim = $1", [v.nim]);
    await admin("PATCH", `${roll(NOT_OPEN)}/${v.id}`, { faculty_name: "Fakultas Contoh Ekonomi", study_program_name: "Manajemen Contoh" });
    expect(await sql("SELECT faculty_code, program_code, class_label FROM students WHERE nim = $1", [v.nim])).toEqual([{ faculty_code: "FEB", program_code: "MJ", class_label: "K" }]);
  });

  test.each([
    ["LECTURER", "lecturers", "nidn", "faculty_code = 'FT'", "faculty_code"],
    ["STAFF", "staff_members", "nip", "unit_code = 'BAU', unit_name = 'Biro Contoh Umum'", "concat(unit_code, unit_name)"],
    ["STUDENT", "students", "nim", "faculty_code = 'FT', program_code = 'TI', cohort_year = 2022, class_label = 'K'", "concat(faculty_code, program_code, cohort_year, class_label)"],
  ])("a %s whose details are on the identity row only keeps them through a rename and an upsert", async (type, table, key, set, read) => {
    const v = await add(NOT_OPEN, { voter_type: type });
    await sql(`UPDATE ${table} SET ${set} WHERE ${key} = $1`, [v.nim]);
    const details = () => sql(`SELECT ${read} AS d FROM ${table} WHERE ${key} = $1`, [v.nim]);
    const before = await details();
    expect((await admin("PATCH", `${roll(NOT_OPEN)}/${v.id}`, { name: "Ganti Nama" })).status).toBe(200);
    expect((await admin("POST", roll(NOT_OPEN), { nim: v.nim, name: "Ganti Lagi", voter_type: type })).status).toBe(200);
    expect(await details()).toEqual(before);
  });
});

describe("state rules of adding, and account email", () => {
  beforeEach(resetVotes);

  test("after voting has ended no one is added; a voter on the roll can still be corrected", async () => {
    const before = await sql("SELECT count(*) AS n FROM voters");
    expect(await admin("POST", roll(6), { nim: "77100", name: "Terlambat" })).toMatchObject({ status: 409, body: { code: "VOTING_ENDED" } });
    expect(await sql("SELECT count(*) AS n FROM voters")).toEqual(before);
    const { upsertVoter } = await import("@/server/roll/admin");
    const { withClock } = await import("@/server/clock");
    const [{ voting_end_at }] = await sql<{ voting_end_at: Date }>("SELECT voting_end_at FROM elections WHERE id = $1", [OPEN]);
    const row = (nim: string) => ({ nim, name: "Terlambat", voterType: "STUDENT" as const });
    // The stored status may lag behind the window.
    await expect(withClock(voting_end_at, () => upsertVoter(OPEN, row("77100"), actor))).rejects.toMatchObject({ status: 409, code: "VOTING_ENDED" });
    const v = await add(OPEN);
    await expect(withClock(voting_end_at, () => upsertVoter(OPEN, row(v.nim), actor))).resolves.toMatchObject({ created_election_voter: false });
  });

  test("POST on a voter who has voted: 403 for their data and nothing written; the same data or a method passes", async () => {
    await cast(cookies.STUDENT, 1);
    const read = "SELECT v.name, v.email, a.email AS account, s.name AS identity FROM voters v JOIN user_accounts a ON a.voter_id = v.id JOIN students s ON s.id = v.student_id WHERE v.id = 1";
    const before = await sql(read);
    const same = { nim: "2000000001", name: "Mahasiswa Contoh Satu", voter_type: "STUDENT" };
    for (const more of [{ name: "Lain" }, { email: "lain@example.test" }, { semester: 7 }]) {
      expect(await admin("POST", roll(OPEN), { ...same, ...more }), JSON.stringify(more)).toMatchObject({ status: 403, body: { code: "VOTER_HAS_VOTED" } });
    }
    expect(await sql(read)).toEqual(before);
    expect((await admin("POST", roll(OPEN), { ...same, voting_method: "ONLINE" })).status).toBe(200);
  });

  test("a changed email reaches the account; one of another account answers 409 and changes nothing", async () => {
    const v = await add(NOT_OPEN, { email: "lama@example.test" });
    const emails = async () => (await sql("SELECT v.email, a.email AS account FROM voters v JOIN user_accounts a ON a.voter_id = v.id WHERE v.id = $1", [v.voterId]))[0];
    const patch = (email: string) => admin("PATCH", `${roll(NOT_OPEN)}/${v.id}`, { email });
    expect((await patch("baru@example.test")).status).toBe(200);
    expect(await emails()).toEqual({ email: "baru@example.test", account: "baru@example.test" });
    expect(await patch("ADMIN@example.test")).toMatchObject({ status: 409, body: { code: "DUPLICATE" } });
    expect(await admin("POST", roll(NOT_OPEN), { nim: v.nim, name: "X", email: "ADMIN@example.test" })).toMatchObject({ status: 409, body: { code: "DUPLICATE" } });
    expect(await emails()).toEqual({ email: "baru@example.test", account: "baru@example.test" });
    expect((await patch("")).status).toBe(200);
    expect(await emails()).toEqual({ email: null, account: null });
  });

  test("an election id above int4 is not found", async () => {
    const e = 2 ** 31;
    expect((await admin("POST", roll(e), { nim: "77001", name: "X" })).status).toBe(404);
    for (const [method, path] of [["PATCH", "/1"], ["PUT", "/1"], ["DELETE", "/1"], ["POST", "/1/blacklist"], ["POST", "/1/unblacklist"], ["GET", "/1"], ["GET", "/1/signature"]]) {
      expect((await admin(method, `${roll(e)}${path}`, method === "GET" ? undefined : {})).status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("blacklist", () => {
  beforeEach(resetVotes);

  test("a voter who voted: account blocked, sessions revoked, the ballot stays counted", async () => {
    const cookie = await sessionCookie(3);
    expect((await cast(cookie, 1)).status).toBe(200);
    const id = await enrolment(1);
    expect((await admin("POST", `${roll(OPEN)}/${id}/blacklist`, { reason: "Uji" })).body.data).toEqual({ message: "Akun pemilih berhasil di-blacklist" });
    expect(await tally()).toEqual({ 1: 1 });
    const state = "SELECT vs.is_eligible, vs.has_voted, a.is_active, (SELECT count(*) FROM user_sessions s WHERE s.user_id = a.id AND revoked_at IS NULL) AS live FROM voter_status vs JOIN user_accounts a USING (voter_id) WHERE vs.election_id = 1 AND vs.voter_id = 1";
    expect(await sql(state)).toEqual([{ is_eligible: false, has_voted: true, is_active: false, live: 0 }]);
    expect((await api(cookie, "GET", "/auth/me")).status).toBe(401);
    expect(await sql("SELECT metadata FROM admin_audit_log WHERE action = 'voter.blacklist' AND entity_id = '1'")).toEqual([{ metadata: { election_id: 1, reason: "Uji" } }]);
    expect((await admin("POST", `${roll(OPEN)}/${id}/unblacklist`)).status).toBe(200);
    expect(await sql(state)).toEqual([{ is_eligible: true, has_voted: true, is_active: true, live: 0 }]);
    cookies.STUDENT = await sessionCookie(3);
    expect(await cast(cookies.STUDENT, 2)).toMatchObject({ status: 409 });
  });

  test("open check-ins end: CANCELLED by the admin, an overdue one EXPIRED", async () => {
    const live = await checkin(4, "APPROVED");
    const late = await checkin(7, "PENDING", -1);
    for (const v of [4, 7]) await admin("POST", `${roll(OPEN)}/${await enrolment(v)}/blacklist`);
    expect(await sql("SELECT id, status::text AS status, cancelled_by, ended_at IS NOT NULL AS ended FROM tps_checkins WHERE id = ANY($1::bigint[]) ORDER BY id", [[live, late]])).toEqual([
      { id: live, status: "CANCELLED", cancelled_by: "ADMIN", ended: true },
      { id: late, status: "EXPIRED", cancelled_by: null, ended: true },
    ]);
  });

  test("the account stays blocked while another election blocks the voter; PUT is_eligible is the same path", async () => {
    const v = await add(NOT_OPEN);
    const other = (await admin("POST", roll(OPEN), { nim: v.nim, name: "Dua Pemilu" })).body.data.election_voter_id;
    const active = async () => (await sql<{ is_active: boolean }>("SELECT is_active FROM user_accounts WHERE voter_id = $1", [v.voterId]))[0].is_active;
    await admin("PUT", `${roll(NOT_OPEN)}/${v.id}`, { is_eligible: false });
    await admin("POST", `${roll(OPEN)}/${other}/blacklist`);
    await admin("POST", `${roll(OPEN)}/${other}/unblacklist`);
    expect(await active()).toBe(false);
    expect((await admin("PUT", `${roll(NOT_OPEN)}/${v.id}`, { is_eligible: true })).body.status.is_eligible).toBe(true);
    expect(await active()).toBe(true);
  });

  test.skipIf(testDb().engine === "pglite")("unblacklisting in one election while another blacklists leaves the account blocked (Docker)", async () => {
    const v = await add(NOT_OPEN);
    const other = (await admin("POST", roll(OPEN), { nim: v.nim, name: "Dua Pemilu" })).body.data.election_voter_id as number;
    await admin("POST", `${roll(NOT_OPEN)}/${v.id}/blacklist`);
    const { setBlacklisted } = await import("@/server/roll/admin");
    const [holder, observer] = [await connect(), await connect()];
    try {
      // Held here, both queue for the account, the blacklist first.
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM user_accounts WHERE voter_id = $1 FOR UPDATE", [v.voterId]);
      const blacklist = setBlacklisted(OPEN, other, true, null, actor);
      await untilWaiting(observer, 1);
      const unblacklist = setBlacklisted(NOT_OPEN, v.id, false, null, actor);
      await untilWaiting(observer, 2);
      await holder.query("COMMIT");
      await Promise.all([blacklist, unblacklist]);
    } finally {
      await holder.end();
      await observer.end();
    }
    expect(await sql("SELECT is_active FROM user_accounts WHERE voter_id = $1", [v.voterId])).toEqual([{ is_active: false }]);
  });

  test("unblacklisting a voter who was not blacklisted leaves an account an admin deactivated alone", async () => {
    const v = await add(OPEN);
    await sql("UPDATE user_accounts SET is_active = false WHERE voter_id = $1", [v.voterId]);
    expect((await admin("POST", `${roll(OPEN)}/${v.id}/unblacklist`)).status).toBe(200);
    await admin("PUT", `${roll(OPEN)}/${v.id}`, { is_eligible: true });
    expect(await sql("SELECT is_active FROM user_accounts WHERE voter_id = $1", [v.voterId])).toEqual([{ is_active: false }]);
  });

  test("the id is the enrolment, never someone else's voter id", async () => {
    const v = await add(OPEN);
    expect(v.id).not.toBe(v.voterId);
    if ((await sql("SELECT 1 FROM election_voters WHERE id = $1", [v.voterId])).length === 0) {
      expect((await admin("POST", `${roll(OPEN)}/${v.voterId}/blacklist`)).status).toBe(404);
    }
    expect((await admin("POST", `${roll(OPEN)}/99999/blacklist`)).body).toMatchObject({ code: "NOT_FOUND" });
    expect((await admin("POST", `${roll(OPEN)}/x/blacklist`)).body).toMatchObject({ message: "ID tidak valid" });
  });
});

describe("deleting", () => {
  beforeEach(resetVotes);

  test("refused for a voter who voted, and for any voter once voting has opened", async () => {
    await cast(cookies.STUDENT, 1);
    expect(await admin("DELETE", `${roll(OPEN)}/${await enrolment(1)}`)).toMatchObject({ status: 403, body: { code: "VOTER_HAS_VOTED" } });
    expect(await admin("DELETE", `${roll(OPEN)}/${await enrolment(5)}`)).toMatchObject({ status: 409, body: { code: "VOTER_LOCKED" } });
    // The stored status may lag: the window alone, or one vote alone, is enough.
    const v = await add(NOT_OPEN);
    const { withClock } = await import("@/server/clock");
    const [{ voting_start_at }] = await sql<{ voting_start_at: Date }>("SELECT voting_start_at FROM elections WHERE id = $1", [NOT_OPEN]);
    const { deleteVoter } = await import("@/server/roll/admin");
    await expect(withClock(voting_start_at, () => deleteVoter(NOT_OPEN, v.id, actor))).rejects.toMatchObject({ status: 409, code: "VOTER_LOCKED" });
    expect(await sql("SELECT 1 AS n FROM election_voters WHERE id = $1", [v.id])).toHaveLength(1);
  });

  test("before voting: every row of the voter goes, the identity row stays, others are untouched", async () => {
    const v = await add(NOT_OPEN);
    const [{ id: account }] = await sql<{ id: number }>("SELECT id FROM user_accounts WHERE voter_id = $1", [v.voterId]);
    await sessionCookie(account);
    await sql("INSERT INTO tps (id, election_id, code, name, location, voting_date, open_time, close_time) VALUES (900, $1, 'T900', 'Uji', 'Aula', current_date, '08:00', '16:00') ON CONFLICT DO NOTHING", [NOT_OPEN]);
    await sql("INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at) VALUES ($1, 900, $2, 'PENDING', 'VOTER_SCAN', now())", [NOT_OPEN, v.voterId]);
    expect(await admin("DELETE", `${roll(NOT_OPEN)}/${v.id}`)).toMatchObject({ status: 200, body: { message: "Pemilih berhasil dihapus" } });
    for (const [table, column, value] of [["voters", "id", v.voterId], ["election_voters", "voter_id", v.voterId], ["voter_status", "voter_id", v.voterId], ["tps_checkins", "voter_id", v.voterId], ["user_accounts", "id", account], ["user_sessions", "user_id", account]] as const) {
      expect(await sql(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [value]), table).toEqual([]);
    }
    expect(await sql("SELECT 1 AS n FROM students WHERE nim = $1", [v.nim])).toHaveLength(1);
    expect(await sql("SELECT metadata->>'nim' AS nim, metadata->>'removed_voter' AS removed FROM admin_audit_log WHERE action = 'voter.delete' AND entity_id = $1", [String(v.voterId)])).toEqual([{ nim: v.nim, removed: "true" }]);
    expect((await admin("DELETE", `${roll(NOT_OPEN)}/${v.id}`)).status).toBe(404);
    // The same person can be added again.
    expect((await admin("POST", roll(NOT_OPEN), { nim: v.nim, name: "Kembali" })).body.data.created_voter).toBe(true);
  });

  test("a voter on another roll loses this enrolment only", async () => {
    const v = await add(NOT_OPEN);
    await admin("POST", roll(OPEN), { nim: v.nim, name: "Dua Pemilu" });
    expect((await admin("DELETE", `${roll(NOT_OPEN)}/${v.id}`)).status).toBe(200);
    expect(await sql("SELECT ev.election_id FROM election_voters ev JOIN user_accounts a USING (voter_id) WHERE ev.voter_id = $1", [v.voterId])).toEqual([{ election_id: OPEN }]);
  });

  test("deleting the enrolment that blacklisted a voter frees the account, unless another roll blocks it or nothing was blocked", async () => {
    const active = async (id: number) => (await sql<{ is_active: boolean }>("SELECT is_active FROM user_accounts WHERE voter_id = $1", [id]))[0].is_active;
    const both = async () => {
      const v = await add(NOT_OPEN);
      return { ...v, other: (await admin("POST", roll(OPEN), { nim: v.nim, name: "Dua Pemilu" })).body.data.election_voter_id as number };
    };
    const freed = await both();
    await admin("POST", `${roll(NOT_OPEN)}/${freed.id}/blacklist`);
    expect(await active(freed.voterId)).toBe(false);
    expect((await admin("DELETE", `${roll(NOT_OPEN)}/${freed.id}`)).status).toBe(200);
    expect(await active(freed.voterId)).toBe(true);

    const blocked = await both();
    await admin("POST", `${roll(NOT_OPEN)}/${blocked.id}/blacklist`);
    await admin("POST", `${roll(OPEN)}/${blocked.other}/blacklist`);
    expect((await admin("DELETE", `${roll(NOT_OPEN)}/${blocked.id}`)).status).toBe(200);
    expect(await active(blocked.voterId)).toBe(false);

    const byAdmin = await both();
    await sql("UPDATE user_accounts SET is_active = false WHERE voter_id = $1", [byAdmin.voterId]);
    expect((await admin("DELETE", `${roll(NOT_OPEN)}/${byAdmin.id}`)).status).toBe(200);
    expect(await active(byAdmin.voterId)).toBe(false);
  });
});

describe.skipIf(testDb().engine !== "docker")("locks (Docker)", () => {
  beforeEach(resetVotes);

  test("a cast in flight: blacklist waits, then blocks a voter whose ballot counts", async () => {
    const { withTx } = await import("@/server/db");
    const { castOnlineInTx } = await import("@/server/voting/cast");
    const { setBlacklisted } = await import("@/server/roll/admin");
    const observer = await connect();
    try {
      const r = await interleave(
        observer,
        (atBarrier) => withTx(async (tx) => { await castOnlineInTx(tx, { electionId: OPEN, voterId: 1, candidateId: 1, keyHash: "k" }); await atBarrier(); }),
        () => setBlacklisted(OPEN, 1, true, null, actor),
      );
      expect(r).toMatchObject({ first: { status: "fulfilled" }, second: { status: "fulfilled" }, secondWaited: true });
      expect(await sql("SELECT is_eligible, has_voted FROM voter_status WHERE election_id = 1 AND voter_id = 1")).toEqual([{ is_eligible: false, has_voted: true }]);
      expect(await tally()).toEqual({ 1: 1 });
    } finally {
      await observer.end();
    }
  });

  test("a check-in that holds voter_status inserts its row while an edit holds the voter: no deadlock", async () => {
    const { withTx } = await import("@/server/db");
    const { lockElectionKeyShare, lockVoterStatus } = await import("@/server/locks");
    const { editVoter } = await import("@/server/roll/admin");
    const observer = await connect();
    try {
      const r = await interleave(
        observer,
        (atBarrier) =>
          withTx(async (tx) => {
            await lockElectionKeyShare(tx, OPEN);
            await lockVoterStatus(tx, OPEN, [4]);
            await atBarrier();
            await tx.query("INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at) VALUES (1, 1, 4, 'PENDING', 'VOTER_SCAN', now() + interval '5 minutes')");
          }),
        () => editVoter(OPEN, 4, { fields: { name: "Diedit" } }, actor),
      );
      expect(r).toMatchObject({ first: { status: "fulfilled" }, second: { status: "fulfilled" }, secondWaited: true });
    } finally {
      await observer.end();
    }
  });

  test("the same new voter added to two elections at once is one voter with one account", async () => {
    const both = await Promise.all([OPEN, NOT_OPEN].map((e) => admin("POST", roll(e), { nim: "SAMA0001", name: "Satu Orang" })));
    // One of the two may have to give way on the account; trying again succeeds.
    for (const [i, r] of both.entries()) {
      if (r.status !== 200) expect((await admin("POST", roll([OPEN, NOT_OPEN][i]), { nim: "SAMA0001", name: "Satu Orang" })).status).toBe(200);
    }
    expect(await sql("SELECT (SELECT count(*) FROM voters WHERE nim = 'SAMA0001') AS v, (SELECT count(*) FROM user_accounts WHERE username = 'SAMA0001') AS a, (SELECT count(*) FROM election_voters WHERE nim = 'SAMA0001') AS e")).toEqual([
      { v: 1, a: 1, e: 2 },
    ]);
  });
});
