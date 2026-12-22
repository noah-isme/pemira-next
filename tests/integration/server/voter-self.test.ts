/**
 * Voter self-service (plan step 21) on the seeded target schema: identity edits through the triggers, the voting
 * method preference as one column with no authorisation effect, role checks, and password change.
 */
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { dispatch } from "../support/dispatch";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";

const { query } = await import("@/server/db");
const { verifyPassword } = await import("@/server/auth/password");

const A = TARGET_SEED.accounts;
let student: string, lecturer: string, staff: string, admin: string;

async function call(cookie: string | null, method: string, path: string, body?: unknown, ip = "10.0.0.1") {
  const res = await dispatch(`http://localhost/api/v1${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), origin: "http://127.0.0.1:3000", "x-real-ip": ip, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any -- asserted per test
}

const one = async (sql: string) => (await query(sql)).rows[0];
const dump = async () => {
  const out: Record<string, unknown[]> = {};
  for (const t of ["voters", "students", "lecturers", "staff_members", "election_voters", "voter_status", "user_accounts", "tps_checkins"]) {
    out[t] = (await query(`SELECT * FROM ${t} ORDER BY id`)).rows;
  }
  return out;
};

const ROUTES: [string, string][] = [
  ["GET", "/voters/me/complete-profile"],
  ["PUT", "/voters/me/profile"],
  ["PUT", "/voters/me/voting-method"],
  ["POST", "/voters/me/change-password"],
  ["GET", "/voters/me/participation-stats"],
  ["DELETE", "/voters/me/photo"],
  ["GET", "/voters/me/elections/1/status"],
  ["GET", "/elections/1/me/status"],
  ["GET", "/elections/1/me/history"],
];

describe(`voter self-service on ${testDb().engine}`, () => {
  beforeAll(async () => {
    await loadTargetSeed();
    student = await sessionCookie(A.STUDENT.id);
    lecturer = await sessionCookie(A.LECTURER.id);
    staff = await sessionCookie(A.STAFF.id);
    admin = await sessionCookie(A.ADMIN.id);
  });
  beforeEach(async () => {
    await query("DELETE FROM auth_throttle");
  });

  test("a state-changing request from another origin is refused before anything happens", async () => {
    const res = await dispatch("http://localhost/api/v1/voters/me/profile", {
      method: "PUT",
      headers: { cookie: student, origin: "https://evil.example" },
      body: JSON.stringify({ email: "x@example.test" }),
    });
    expect(res.status).toBe(403);
    expect(await one("SELECT email FROM voters WHERE id = 1")).toEqual({ email: "2000000001@example.test" });
  });

  test("anonymous calls are 401 on every route", async () => {
    for (const [method, path] of ROUTES) {
      const r = await call(null, method, path);
      expect([path, r.status, r.body.code]).toEqual([path, 401, "UNAUTHORIZED"]);
    }
  });

  test("an account without a voter is refused and writes nothing (Go would write the voter sharing its user id)", async () => {
    const before = await dump();
    const forbidden = [
      ["PUT", "/voters/me/profile", { email: "intruder@example.test" }],
      ["PUT", "/voters/me/voting-method", { election_id: 1, preferred_method: "TPS" }],
      ["GET", "/voters/me/participation-stats", undefined],
      ["DELETE", "/voters/me/photo", undefined],
      ["GET", "/voters/me/elections/1/status", undefined],
    ] as const;
    for (const [method, path, body] of forbidden) {
      const r = await call(admin, method, path, body);
      expect([path, r.status, r.body.code]).toEqual([path, 403, "FORBIDDEN"]);
    }
    for (const path of ["/elections/1/me/status", "/elections/1/me/history"]) {
      const r = await call(admin, "GET", path);
      expect([path, r.status, r.body.code]).toEqual([path, 403, "VOTER_MAPPING_MISSING"]);
    }
    expect((await call(admin, "GET", "/voters/me/complete-profile")).status).toBe(404);
    expect(await dump()).toEqual(before);
  });

  test("an identity edit of a seeded student reaches `students` through the trigger", async () => {
    const r = await call(student, "PUT", "/voters/me/profile", { faculty_code: "FEB", study_program_code: "MJ", cohort_year: 2021, class_label: "Z" });
    expect(r.status).toBe(200);
    expect(r.body.data.updated_fields).toEqual(["faculty_code", "study_program_code", "cohort_year", "class_label"]);
    expect(await one("SELECT faculty_code, program_code, cohort_year, class_label FROM students WHERE id = 1")).toEqual({
      faculty_code: "FEB",
      program_code: "MJ",
      cohort_year: 2021,
      class_label: "Z",
    });
    const profile = (await call(student, "GET", "/voters/me/complete-profile")).body.data.personal_info;
    expect([profile.faculty_name, profile.study_program_name, profile.cohort_year]).toEqual(["Fakultas Contoh Ekonomi", "Manajemen Contoh", 2021]);
  });

  test("lecturer and staff edits reach their identity rows; unit names are resolved to codes", async () => {
    expect((await call(lecturer, "PUT", "/voters/me/profile", { class_label: "Lektor Kepala" })).status).toBe(200);
    expect(await one('SELECT "position", faculty_code FROM lecturers WHERE id = 1')).toEqual({ position: "Lektor Kepala", faculty_code: "FT" });
    const r = await call(staff, "PUT", "/voters/me/profile", { faculty_code: "Biro Contoh Umum", class_label: "Kepala" });
    expect(r.body.data.updated_fields).toEqual(["faculty_code", "class_label"]);
    expect(await one('SELECT unit_code, unit_name, "position" FROM staff_members WHERE id = 1')).toEqual({
      unit_code: "BAU",
      unit_name: "Biro Contoh Umum",
      position: "Kepala",
    });
  });

  test("values outside the master data are not stored, and a contact edit leaves the identity row alone", async () => {
    const before = await one("SELECT * FROM lecturers WHERE id = 1");
    const r = await call(lecturer, "PUT", "/voters/me/profile", { phone: "081200000009", faculty_code: "nope", study_program_code: "Lektor", cohort_year: 2000 });
    expect(r.body.data.updated_fields).toEqual(["phone"]);
    expect(await one("SELECT * FROM lecturers WHERE id = 1")).toEqual(before);
  });

  test("bad input: Go's codes, nothing written", async () => {
    const before = await dump();
    const cases: [unknown, string][] = [
      ["{", "INVALID_JSON"],
      [[1], "INVALID_JSON"],
      [{ email: 5 }, "INVALID_JSON"],
      [{ cohort_year: "2022" }, "INVALID_JSON"],
      [{ email: "bukan-email" }, "INVALID_EMAIL"],
      [{ phone: "12345" }, "INVALID_PHONE"],
    ];
    for (const [body, code] of cases) {
      const r = await call(student, "PUT", "/voters/me/profile", body);
      expect([r.status, r.body.code]).toEqual([400, code]);
    }
    expect((await call(student, "PUT", "/voters/me/voting-method", { preferred_method: "TPS" })).body.message).toBe("election_id wajib diisi");
    expect((await call(student, "PUT", "/voters/me/voting-method", { election_id: 1, preferred_method: "PIGEON" })).status).toBe(400);
    expect(await dump()).toEqual(before);
  });

  test("changing the preference changes one column and no authorisation outcome", async () => {
    const statusBefore = (await call(student, "GET", "/elections/1/me/status")).body;
    const before = await dump();
    const r = await call(student, "PUT", "/voters/me/voting-method", { election_id: 1, preferred_method: "TPS" });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ new_method: "TPS", warning: "" });
    const after = await dump();
    const changed: string[] = [];
    for (const [table, rows] of Object.entries(after)) {
      expect(rows.length).toBe(before[table].length);
      rows.forEach((row, i) => {
        for (const [k, v] of Object.entries(row as object)) {
          const old = (before[table][i] as Record<string, unknown>)[k];
          if (JSON.stringify(old) !== JSON.stringify(v)) changed.push(`${table}.${k}`);
        }
      });
    }
    // updated_at is the table's trigger.
    expect(changed.sort()).toEqual(["election_voters.updated_at", "election_voters.voting_method"]);
    const statusAfter = (await call(student, "GET", "/elections/1/me/status")).body;
    expect(statusAfter).toEqual({ ...statusBefore, method: "TPS", preferred_method: "TPS" });
    expect((await call(student, "GET", "/voters/me/elections/1/status")).body.data.voting_method).toBe("TPS");
  });

  test("refusals: not enrolled, open check-in (to ONLINE only), already voted", async () => {
    const set = (preferred_method: string, election_id = 1) => call(student, "PUT", "/voters/me/voting-method", { election_id, preferred_method });
    expect((await set("TPS", 2)).status).toBe(404);
    await query("INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at) VALUES (1, 1, 1, 'PENDING', 'VOTER_SCAN', now() + interval '1 hour')");
    expect((await set("ONLINE")).body.code).toBe("ALREADY_CHECKED_IN");
    expect((await set("TPS")).status).toBe(200);
    const history = (await call(student, "GET", "/elections/1/me/history")).body;
    expect(history.checkins).toMatchObject([{ type: "CHECKIN", details: "Status PENDING (TPS 1)" }]);
    await query("DELETE FROM tps_checkins");
    const signedIn = (await call(lecturer, "GET", "/voters/me/participation-stats")).body.data.summary.participated;
    expect(signedIn).toBe(0);
    await query("UPDATE voter_status SET has_voted = true, voting_method = 'TPS', tps_id = 2, voted_at = now() WHERE election_id = 1 AND voter_id = 3");
    const r = await call(lecturer, "PUT", "/voters/me/voting-method", { election_id: 1, preferred_method: "ONLINE" });
    expect([r.status, r.body.code]).toEqual([400, "ALREADY_VOTED"]);
    expect((await call(lecturer, "GET", "/elections/1/me/status")).body).toMatchObject({ has_voted: true, method: "TPS", preferred_method: "ONLINE", tps_id: 2 });
  });

  test("an ineligible voter is allowed neither channel, whatever the preference; a voter off the roll gets the empty answers", async () => {
    await query("UPDATE voter_status SET is_eligible = false WHERE election_id = 1 AND voter_id = 6");
    expect((await call(staff, "GET", "/elections/1/me/status")).body).toMatchObject({ eligible: false, online_allowed: false, tps_allowed: false });
    expect((await call(staff, "GET", "/voters/me/elections/1/status")).body.data.is_blacklisted).toBe(true);
    expect((await call(staff, "GET", "/elections/2/me/status")).body).toEqual({
      election_id: 2,
      voter_id: 6,
      eligible: false,
      has_voted: false,
      method: "NONE",
      online_allowed: false,
      tps_allowed: false,
    });
    expect((await call(staff, "GET", "/elections/2/me/history")).body).toEqual({ voting: [], checkins: [], registration: [], qr: [], activities: [] });
    expect((await call(staff, "GET", "/elections/999/me/status")).body.code).toBe("ELECTION_NOT_FOUND");
    expect((await call(staff, "GET", "/elections/999/me/history")).status).toBe(404);
    expect((await call(staff, "GET", "/elections/abc/me/history")).status).toBe(400);
  });

  test("delete photo clears the column", async () => {
    await query("UPDATE voters SET photo_url = 'https://example.test/p.png' WHERE id = 1");
    expect((await call(student, "DELETE", "/voters/me/photo")).status).toBe(200);
    expect(await one("SELECT photo_url FROM voters WHERE id = 1")).toEqual({ photo_url: null });
  });

  test("change password: validation, wrong current, success, then throttled", async () => {
    const body = (current_password: string, new_password: string, confirm_password = new_password) => ({
      current_password,
      new_password,
      confirm_password,
    });
    const change = (b: unknown) => call(student, "POST", "/voters/me/change-password", b);
    const hash = async () => ((await one(`SELECT password_hash FROM user_accounts WHERE id = ${A.STUDENT.id}`)) as { password_hash: string }).password_hash;
    const original = await hash();
    expect((await change(body(FIXTURE_PASSWORD, "short"))).body.code).toBe("PASSWORD_TOO_SHORT");
    expect((await change(body(FIXTURE_PASSWORD, FIXTURE_PASSWORD))).body.code).toBe("PASSWORD_SAME");
    expect((await change(body("", "long-enough-1"))).body.code).toBe("VALIDATION_ERROR");
    const wrong = await change(body("not-it", "long-enough-1"));
    expect([wrong.status, wrong.body.code]).toEqual([401, "INVALID_PASSWORD"]);
    expect(await hash()).toBe(original);
    expect((await change(body(FIXTURE_PASSWORD, "long-enough-1"))).status).toBe(200);
    expect((await verifyPassword("long-enough-1", await hash())).ok).toBe(true);
    const statuses: number[] = [];
    for (let i = 0; i < 30 && statuses.at(-1) !== 429; i++) statuses.push((await change(body("not-it", "long-enough-2"))).status);
    expect(statuses.at(-1)).toBe(429);
  });
});
