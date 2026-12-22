/** Voter roll import (plan step 28, docs/import-format.md), through its endpoints and the storage stand-in. */
import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { commit, csv, HEADER, importPath, importRoll, preview, snapshot, upload } from "../support/roll-import";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startStorageStub } from "../support/storage-stub";
import { api, cast, resetVotes, tally } from "../support/voting";

const OPEN = 1;
/** Seeded election 2 is in registration: its voting has not opened. */
const NOT_OPEN = 2;
const ENDED = TARGET_SEED.endedUnsealedElectionId;
const cookies: Record<string, string> = {};
let admin = "";
let stub: Awaited<ReturnType<typeof startStorageStub>>;

async function sql<R = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<R[]> {
  const { query } = await import("@/server/db");
  return (await query<R & Record<string, unknown>>(text, params)).rows as R[];
}
const stored = async (): Promise<string[]> => ((await (await fetch(`${stub.url}/__uploads`)).json()) as { path: string }[]).map((o) => o.path);
const rejected = (r: { body: Record<string, any> }) => r.body.data.rejected_rows as { row: number; nim: string; reasons: string[] }[]; // eslint-disable-line @typescript-eslint/no-explicit-any -- as Answer
const nameOf = async (nim: string) => (await sql<{ name: string }>("SELECT name FROM voters WHERE nim = $1", [nim]))[0]?.name;

beforeAll(async () => {
  stub = await startStorageStub();
  await loadTargetSeed();
  for (const [role, a] of Object.entries(TARGET_SEED.accounts)) cookies[role] = await sessionCookie(a.id);
  admin = cookies.ADMIN;
});
afterAll(() => stub?.stop());
beforeEach(async () => void (await fetch(`${stub.url}/__reset`, { method: "POST" })));

describe(`importing on ${testDb().engine}`, () => {
  afterEach(async () => expect(await stored(), "the bucket holds nothing after an import").toEqual([]));

  test("the preview writes nothing; the commit makes each voter fully present, and unable to sign in", async () => {
    const file = csv(
      "0028000001,Žoë Ünal,Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,zoe@example.test,0812,",
      '0028000002,"Dr. Sari, M.T.",Fakultas Contoh Ekonomi,,,,,LECTURER',
      "0028000003,=1+1,Biro Contoh Umum,,,,,STAFF",
    );
    const path = await upload(admin, NOT_OPEN, file);
    const before = await snapshot();
    const p = await preview(admin, NOT_OPEN, path);
    expect(p.status, p.text).toBe(200);
    expect(await snapshot()).toEqual(before);
    expect(p.body.data).toMatchObject({
      content_hash: createHash("sha256").update(file).digest("hex"),
      summary: { total_rows: 3, new_voters: 3, known_voters: 0, overwritten_voters: 0, updated_voters: 0, unchanged_voters: 0, new_accounts: 3, superseded_rows: 0, rejected_rows: 0 },
      new_voters: [{ row: 2, nim: "0028000001", name: "Žoë Ünal", voter_type: "STUDENT", known: false }, { row: 3 }, { row: 4 }],
      updated_voters: [],
      rejected_rows: [],
      warnings: { ignored_columns: [], multiline_rows: [], unknown_faculties: [], unknown_study_programs: [], voter_type_kept: [] },
    });

    const c = await commit(admin, NOT_OPEN, path, p.body.data.content_hash);
    expect(c.status, c.text).toBe(200);
    expect(c.body.data.summary).toEqual(p.body.data.summary);
    for (const [nim, type, table, key, faculty] of [
      ["0028000001", "STUDENT", "students", "nim", "FT"],
      ["0028000002", "LECTURER", "lecturers", "nidn", "FEB"],
      ["0028000003", "STAFF", "staff_members", "nip", "BAU"],
    ]) {
      expect(
        await sql(
          `SELECT v.faculty_code, i.name = v.name AS same_name, num_nonnulls(v.student_id, v.lecturer_id, v.staff_id) AS links, ev.status::text AS status, vs.is_eligible, vs.has_voted,
                  a.username, a.role::text AS role, a.password_hash, a.activated_at, a.is_active
             FROM voters v JOIN ${table} i ON i.${key} = v.nim JOIN election_voters ev ON ev.voter_id = v.id AND ev.election_id = $2
             JOIN voter_status vs ON vs.voter_id = v.id AND vs.election_id = ev.election_id JOIN user_accounts a ON a.voter_id = v.id WHERE v.nim = $1`,
          [nim, NOT_OPEN],
        ),
      ).toEqual([{ faculty_code: faculty, same_name: true, links: 1, status: "PENDING", is_eligible: true, has_voted: false, username: nim, role: type, password_hash: null, activated_at: null, is_active: true }]);
      expect((await api(admin, "GET", `/admin/elections/${NOT_OPEN}/voters?search=${nim}`)).body.data.items).toMatchObject([{ nim, voter_type: type, has_voted: false, is_blacklisted: false }]);
    }
    for (const password of ["0028000001", "x"]) expect((await api(null, "POST", "/auth/login", { username: "0028000001", password })).status).toBe(401);
    expect(await nameOf("0028000003")).toBe("=1+1");
    expect(await sql("SELECT actor_account_id, entity_type, entity_id, metadata FROM admin_audit_log WHERE action = 'roll.import'")).toEqual([
      { actor_account_id: 1, entity_type: "election", entity_id: String(NOT_OPEN), metadata: { content_hash: p.body.data.content_hash, ...p.body.data.summary } },
    ]);

    // The same file again: nothing changes but the audit log.
    const after = await snapshot("admin_audit_log");
    const again = await importRoll(admin, NOT_OPEN, file);
    expect(again.commit.body.data.summary).toMatchObject({ total_rows: 3, new_voters: 0, updated_voters: 0, unchanged_voters: 3, new_accounts: 0 });
    expect(await snapshot("admin_audit_log")).toEqual(after);
  });

  test("semicolons, a byte-order mark, wrong-case headers, quoted delimiters and line breaks", async () => {
    const r = await importRoll(admin, NOT_OPEN, '\ufeffNIM;Name;FACULTY;Study_Program;cohort_year;Catatan\r\n028100;"Ani; ""A""\r\nWijaya";Fakultas Contoh Teknik;Prodi Lain;2022;x\r\n');
    expect(r.commit.status, r.commit.text).toBe(200);
    expect(r.commit.body.data).toMatchObject({ summary: { new_voters: 1 }, warnings: { ignored_columns: ["Catatan"], unknown_study_programs: ["Prodi Lain"] } });
    expect(await nameOf("028100")).toBe('Ani; "A" Wijaya');
  });

  test("a NIM repeated within and across chunks, or with spaces around it: one voter, the last row wins", async () => {
    const rows = Array.from({ length: 1500 }, (_, i) => `R${String(i).padStart(5, "0")},Baris ${i},Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,,,`);
    rows.push("R00000,Terakhir,Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,,,", '" R00001 ",Spasi,Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,,,', "R01400,Dekat,Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,,,");
    const r = await importRoll(admin, NOT_OPEN, csv(...rows));
    expect(r.commit.body.data).toMatchObject({ summary: { total_rows: 1503, new_voters: 1500, superseded_rows: 3, rejected_rows: 0 }, superseded_rows: [2, 3, 1402] });
    expect(r.preview.body.data.new_voters).toHaveLength(100);
    expect([await nameOf("R00000"), await nameOf("R00001"), await nameOf("R01400"), await nameOf("R01499")]).toEqual(["Terakhir", "Spasi", "Dekat", "Baris 1499"]);
    expect(await sql("SELECT count(*) AS n FROM voters WHERE nim LIKE '%R0%'")).toEqual([{ n: 1500 }]);
  });

  test("rows are refused with their reasons, the others are imported", async () => {
    await importRoll(admin, NOT_OPEN, csv("028200,Pemilik,,,2022,pemilik@example.test,,", "028201,Tetap,,,2022,tetap@example.test,,"));
    const r = await importRoll(
      admin,
      NOT_OPEN,
      csv(
        "2.02E+09,Rusak,,,2022,,,",
        "admin.fixture,Bukan Pemilih,,,2022,,,",
        "ADMIN.FIXTURE,Bukan Pemilih,,,2022,,,",
        "028210,Email Admin,,,2022,ADMIN@example.test,,",
        "028211,Email Pemilih Lain,,,2022,Pemilik@example.test,,",
        "028212,Kembar,,,2022,kembar@example.test,,",
        "028213,Kembar Juga,,,2022,KEMBAR@example.test,,",
        "028214,Kurang Kolom,,",
        "028201,Tetap Sendiri,,,2022,tetap@example.test,,",
        "028215,Baik,,,2022,baik@example.test,,",
      ),
    );
    expect(rejected(r.preview)).toEqual([
      { row: 2, nim: "2.02E+09", reasons: ["NIM_SCIENTIFIC"] },
      { row: 3, nim: "admin.fixture", reasons: ["NIM_CASE", "NIM_TAKEN"] },
      { row: 4, nim: "ADMIN.FIXTURE", reasons: ["NIM_CASE", "NIM_TAKEN"] },
      { row: 5, nim: "028210", reasons: ["EMAIL_TAKEN"] },
      { row: 6, nim: "028211", reasons: ["EMAIL_TAKEN"] },
      { row: 7, nim: "028212", reasons: ["EMAIL_DUPLICATE"] },
      { row: 8, nim: "028213", reasons: ["EMAIL_DUPLICATE"] },
      { row: 9, nim: "028214", reasons: ["COLUMN_COUNT"] },
    ]);
    expect(r.preview.body.data.reasons.NIM_SCIENTIFIC).toContain("notasi ilmiah");
    expect(Object.keys(r.preview.body.data.reasons).sort()).toEqual(["COLUMN_COUNT", "EMAIL_DUPLICATE", "EMAIL_TAKEN", "NIM_CASE", "NIM_SCIENTIFIC", "NIM_TAKEN"]);
    expect(rejected(r.commit)).toEqual(rejected(r.preview));
    expect(r.commit.body.data.summary).toMatchObject({ total_rows: 10, new_voters: 1, updated_voters: 1, rejected_rows: 8 });
    expect(await sql("SELECT nim FROM voters WHERE nim LIKE '0282%' ORDER BY 1")).toEqual([{ nim: "028200" }, { nim: "028201" }, { nim: "028215" }]);
  });

  test("a voter without an account, whose stored email now belongs to someone else, is refused in the preview", async () => {
    await sql("INSERT INTO voters (nim, name, email) VALUES ('028300', 'Lama', 'Admin@example.test'), ('028301', 'Lama', 'bersama@example.test')");
    const r = await importRoll(admin, NOT_OPEN, csv("028300,Lama,,,2022,,,", "028301,Lama,,,2022,,,", "028302,Baru,,,2022,bersama@example.test,,"));
    expect(rejected(r.preview).map((x) => x.reasons)).toEqual([["EMAIL_TAKEN"], ["EMAIL_DUPLICATE"], ["EMAIL_DUPLICATE"]]);
    expect(r.commit.status).toBe(200);
  });

  test("a voter already on the roll: identity fields change, blank cells and the voter type do not", async () => {
    await importRoll(admin, NOT_OPEN, csv("028400,Lama,Fakultas Contoh Teknik,Teknik Contoh Informatika,2021,lama@example.test,0811,"));
    await sql("UPDATE election_voters SET status = 'VERIFIED', voting_method = 'TPS' WHERE nim = '028400'");
    const r = await importRoll(admin, NOT_OPEN, csv("028400,Baru,Fakultas Contoh Ekonomi,,2022,,0899,STAFF"));
    expect(r.preview.body.data).toMatchObject({
      summary: { new_voters: 0, updated_voters: 1 },
      updated_voters: [{ row: 2, nim: "028400", changes: { name: ["Lama", "Baru"], phone: ["0811", "0899"], faculty_code: ["FT", "FEB"], cohort_year: [2021, 2022] } }],
      warnings: { voter_type_kept: [2] },
    });
    expect(r.commit.status).toBe(200);
    expect(
      await sql(
        `SELECT v.name, v.email, v.phone, v.faculty_code, v.voter_type, v.cohort_year, s.faculty_code AS identity_faculty, ev.status::text AS status, ev.voting_method::text AS method, a.email AS account_email
           FROM voters v JOIN students s ON s.id = v.student_id JOIN election_voters ev ON ev.voter_id = v.id JOIN user_accounts a ON a.voter_id = v.id WHERE v.nim = '028400'`,
      ),
    ).toEqual([{ name: "Baru", email: "lama@example.test", phone: "0899", faculty_code: "FEB", voter_type: "STUDENT", cohort_year: 2022, identity_faculty: "FEB", status: "VERIFIED", method: "TPS", account_email: "lama@example.test" }]);
  });

  test("a voter known from another election: what is overwritten for both is counted, shown and audited", async () => {
    await importRoll(
      admin,
      OPEN,
      csv("028450,Nama Benar,Fakultas Contoh Teknik,Teknik Contoh Informatika,2022,benar@example.test,0811,", "028451,Dosen Benar,Fakultas Contoh Ekonomi,,,,0812,LECTURER", "028452,Sama,,,2022,,,"),
    );
    const r = await importRoll(admin, NOT_OPEN, csv("028450,Nama Lain,Fakultas Contoh Ekonomi,,2019,,,", "028451,Dosen Benar,,,2020,,,", "028452,Sama,,,2022,,,", "028453,Baru,,,2022,,,"));
    const summary = { new_voters: 4, known_voters: 3, overwritten_voters: 2, updated_voters: 0, new_accounts: 1 };
    expect(r.preview.body.data).toMatchObject({
      summary,
      new_voters: [
        { nim: "028450", voter_type: "STUDENT", known: true },
        { nim: "028451", voter_type: "LECTURER", known: true }, // the stored type, not the file's
        { nim: "028452", known: true },
        { nim: "028453", voter_type: "STUDENT", known: false },
      ],
      updated_voters: [],
    });
    expect(r.preview.body.data.overwritten_voters).toEqual([
      {
        row: 2, nim: "028450", name: "Nama Lain", voter_type: "STUDENT",
        changes: { name: ["Nama Benar", "Nama Lain"], faculty_code: ["FT", "FEB"], faculty_name: ["Fakultas Contoh Teknik", "Fakultas Contoh Ekonomi"], cohort_year: [2022, 2019] },
      },
      { row: 3, nim: "028451", name: "Dosen Benar", voter_type: "LECTURER", changes: { cohort_year: [null, 2020] } },
    ]);
    expect(r.commit.body.data.summary).toEqual(r.preview.body.data.summary);
    expect((await sql<{ metadata: unknown }>("SELECT metadata FROM admin_audit_log WHERE action = 'roll.import' ORDER BY id DESC LIMIT 1"))[0].metadata).toMatchObject(summary);
    expect(await sql("SELECT nim, name, voter_type FROM voters WHERE nim IN ('028450', '028451') ORDER BY 1")).toEqual([
      { nim: "028450", name: "Nama Lain", voter_type: "STUDENT" },
      { nim: "028451", name: "Dosen Benar", voter_type: "LECTURER" },
    ]);
  });

  test("a change of the cohort year alone keeps the identity details only the identity row has", async () => {
    await importRoll(admin, NOT_OPEN, csv("028510,Dosen,,,,,,LECTURER", "028511,Staf,,,,,,STAFF", "028512,Mahasiswa,,,2021,,,"));
    await sql("UPDATE lecturers SET faculty_code = 'FEB', faculty_name = 'Ekonomi', department_code = 'MJ' WHERE nidn = '028510'");
    await sql("UPDATE staff_members SET unit_code = 'BAU', unit_name = 'Biro' WHERE nip = '028511'");
    await sql("UPDATE students SET faculty_code = 'FT', program_code = 'TI', class_label = 'A' WHERE nim = '028512'");
    const file = csv("028510,Dosen,,,2001,,,LECTURER", "028511,Staf,,,2001,,,STAFF", "028512,Mahasiswa,,,2022,,,");
    expect((await importRoll(admin, NOT_OPEN, file)).commit.body.data.summary).toMatchObject({ updated_voters: 3 });
    expect([
      await sql("SELECT faculty_code, faculty_name, department_code FROM lecturers WHERE nidn = '028510'"),
      await sql("SELECT unit_code, unit_name FROM staff_members WHERE nip = '028511'"),
      await sql("SELECT faculty_code, program_code, cohort_year, class_label FROM students WHERE nim = '028512'"),
    ]).toEqual([
      [{ faculty_code: "FEB", faculty_name: "Ekonomi", department_code: "MJ" }],
      [{ unit_code: "BAU", unit_name: "Biro" }],
      [{ faculty_code: "FT", program_code: "TI", cohort_year: 2022, class_label: "A" }],
    ]);
    expect((await importRoll(admin, NOT_OPEN, file)).commit.body.data.summary).toMatchObject({ updated_voters: 0, unchanged_voters: 3 });
  });

  test("a re-import keeps the unit data a lecturer or staff member already has", async () => {
    await importRoll(admin, NOT_OPEN, csv("028500,Dosen,,,,,,LECTURER", "028501,Staf,,,,,,STAFF"));
    await sql("UPDATE lecturers SET email = 'd@example.test', faculty_code = 'FEB', faculty_name = 'Ekonomi', department_code = 'MJ', department_name = 'Manajemen', position = 'Lektor' WHERE nidn = '028500'");
    await sql("UPDATE staff_members SET email = 's@example.test', unit_code = 'BAU', unit_name = 'Biro', position = 'Kepala' WHERE nip = '028501'");
    const details = async () => [
      await sql("SELECT email, faculty_code, faculty_name, department_code, department_name, position FROM lecturers WHERE nidn = '028500'"),
      await sql("SELECT email, unit_code, unit_name, position FROM staff_members WHERE nip = '028501'"),
    ];
    const before = await details();
    const r = await importRoll(admin, NOT_OPEN, csv("028500,Dosen Baru,,,,,0811,LECTURER", "028501,Staf Baru,,,,,0812,STAFF"));
    expect(r.commit.body.data.summary).toMatchObject({ updated_voters: 2 });
    expect(await details()).toEqual(before);
    expect([await nameOf("028500"), await nameOf("028501")]).toEqual(["Dosen Baru", "Staf Baru"]);
  });

  test.each([
    ["Windows-1252", Buffer.from(`${HEADER}\n1,Zoë,,,2022,,,\n`, "latin1"), "IMPORT_ENCODING"],
    ["empty", "", "IMPORT_EMPTY"],
    ["header only", csv(), "IMPORT_EMPTY"],
    ["without a required column", "nim,name,faculty,cohort_year\n1,A,F,2022\n", "IMPORT_HEADER"],
  ])("a file that is %s is refused and deleted", async (_name, content, code) => {
    const { preview: p } = await importRoll(admin, NOT_OPEN, content);
    expect(p).toMatchObject({ status: 422, body: { code } });
    if (code === "IMPORT_ENCODING") expect(p.body.message).toContain("CSV UTF-8");
  });

  test("a commit whose object is not the previewed one is refused, writes nothing and deletes it", async () => {
    const path = await upload(admin, NOT_OPEN, csv("028600,A,,,2022,,,"));
    const p = await preview(admin, NOT_OPEN, path);
    const { storage } = await import("@/server/storage");
    await storage().upload("imports", path, Buffer.from(csv("028600,B,,,2022,,,")), "text/csv", { upsert: true });
    const before = await snapshot();
    expect(await commit(admin, NOT_OPEN, path, p.body.data.content_hash)).toMatchObject({ status: 409, body: { code: "IMPORT_CHANGED" } });
    expect(await snapshot()).toEqual(before);
    expect(await commit(admin, NOT_OPEN, path, p.body.data.content_hash)).toMatchObject({ status: 404, body: { code: "IMPORT_NOT_FOUND" } });
  });

  test("an account created between the reading and the writing: 409, nothing imported", async () => {
    const { EnrolConflictError } = await import("@/server/enrol");
    const { readRollFile } = await import("@/server/roll/import-file");
    const { importInTx } = await import("@/server/roll/import");
    const { withTx } = await import("@/server/db");
    const file = readRollFile(new TextEncoder().encode(csv("028650,A,,,2022,,,")));
    const actor = { accountId: 1, sessionId: 1, requestId: "test" };
    const before = await snapshot();
    const run = withTx((tx) => {
      const real = tx.query.bind(tx);
      tx.query = (async (text: string, params?: unknown[]) => {
        if (text.includes("INSERT INTO voters")) await real("INSERT INTO user_accounts (username, full_name, role) VALUES ('028650', 'X', 'VIEWER')");
        return real(text, params);
      }) as typeof tx.query;
      return importInTx(tx, NOT_OPEN, file, "0".repeat(64), actor);
    });
    await expect(run).rejects.toBeInstanceOf(EnrolConflictError);
    expect(await snapshot()).toEqual(before);
  });

  test("a person another election commits after the examination is counted as known, with their account", async () => {
    const { readRollFile } = await import("@/server/roll/import-file");
    const { importInTx } = await import("@/server/roll/import");
    const { withTx } = await import("@/server/db");
    const file = readRollFile(new TextEncoder().encode(csv("028660,Nama Berkas,,,2022,,,", "028661,Baru,,,2022,,,")));
    let planted = false;
    const result = await withTx((tx) => {
      const real = tx.query.bind(tx);
      tx.query = (async (text: string, params?: unknown[]) => {
        // The lookup of enrolVoters: what is committed before it is seen by it, and was not by the examination.
        if (!planted && text === "SELECT id FROM voters WHERE nim = ANY($1::text[])") {
          planted = true;
          await real(`WITH v AS (INSERT INTO voters (nim, name, voter_type) VALUES ('028660', 'Nama Lama', 'STUDENT') RETURNING id, nim, name),
                           e AS (INSERT INTO election_voters (election_id, voter_id, nim) SELECT 1, id, nim FROM v),
                           s AS (INSERT INTO voter_status (election_id, voter_id) SELECT 1, id FROM v)
                      INSERT INTO user_accounts (username, full_name, role, voter_id) SELECT nim, name, 'STUDENT', id FROM v`);
        }
        return real(text, params);
      }) as typeof tx.query;
      return importInTx(tx, NOT_OPEN, file, "0".repeat(64), { accountId: 1, sessionId: 1, requestId: "race" });
    });
    expect(planted).toBe(true);
    const summary = { total_rows: 2, new_voters: 2, known_voters: 1, overwritten_voters: 1, updated_voters: 0, new_accounts: 1 };
    expect(result.summary).toMatchObject(summary);
    expect((await sql<{ metadata: unknown }>("SELECT metadata FROM admin_audit_log WHERE request_id = 'race'"))[0].metadata).toMatchObject(summary);
  });

  test("a failure in the last chunk commits nothing", async () => {
    await sql(`CREATE FUNCTION refuse_one() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.username = 'F01499' THEN RAISE EXCEPTION 'planted'; END IF; RETURN NEW; END $$`);
    await sql("CREATE TRIGGER refuse_one BEFORE INSERT ON user_accounts FOR EACH ROW EXECUTE FUNCTION refuse_one()");
    try {
      const path = await upload(admin, NOT_OPEN, csv(...Array.from({ length: 1500 }, (_, i) => `F${String(i).padStart(5, "0")},Gagal ${i},,,2022,,,`)));
      const p = await preview(admin, NOT_OPEN, path);
      const before = await snapshot("admin_audit_log");
      expect((await commit(admin, NOT_OPEN, path, p.body.data.content_hash)).status).toBe(500);
      expect(await snapshot("admin_audit_log")).toEqual(before);
      expect(await sql("SELECT entity_type, metadata->>'status' AS status FROM admin_audit_log WHERE action = 'roll.import.server_error'")).toEqual([{ entity_type: "request", status: "500" }]);
    } finally {
      await sql("DROP TRIGGER refuse_one ON user_accounts");
      await sql("DROP FUNCTION refuse_one()");
    }
  });

  test("an election whose voting has ended is refused at every step, as is one that does not exist", async () => {
    expect(await api(admin, "POST", importPath(ENDED, "upload-url"))).toMatchObject({ status: 409, body: { code: "VOTING_ENDED" } });
    expect((await api(admin, "POST", importPath(9999, "upload-url"))).status).toBe(404);
    const file = csv("028700,Terlambat,,,2022,,,");
    const hash = createHash("sha256").update(file).digest("hex");
    try {
      for (const end of [
        "UPDATE elections SET voting_end_at = now() - interval '1 minute' WHERE id = 1", // the status still says open
        "UPDATE elections SET status = 'VOTING_CLOSED', admin_closed_at = now() WHERE id = 1",
      ]) {
        await resetVotes();
        const [a, b] = [await upload(admin, OPEN, file), await upload(admin, OPEN, file)];
        await sql(end);
        expect(await preview(admin, OPEN, a)).toMatchObject({ status: 409, body: { code: "VOTING_ENDED" } });
        expect(await commit(admin, OPEN, b, hash)).toMatchObject({ status: 409, body: { code: "VOTING_ENDED" } });
      }
      expect(await nameOf("028700")).toBeUndefined();
    } finally {
      await resetVotes();
    }
  });
});

describe("re-importing a roll that people already use", () => {
  test.each([
    ["with voting open", null],
    ["with voting not open", "UPDATE elections SET status = 'QUIET_PERIOD', voting_start_at = now() + interval '1 day' WHERE id = 1"],
  ])("%s: nobody is removed; votes, blacklist, password and codes stay", async (_name, before) => {
    await resetVotes();
    expect((await cast(cookies.STUDENT, 1)).status).toBe(200);
    const [blocked] = await sql<{ id: number; nim: string }>("SELECT id, nim FROM election_voters WHERE election_id = 1 AND voter_id = 3");
    expect((await api(admin, "POST", `/admin/elections/1/voters/${blocked.id}/blacklist`, { reason: "uji" })).status).toBe(200);
    // Someone waiting for activation holds a live code.
    const suffix = before ? "B" : "A";
    await importRoll(admin, OPEN, csv(`0289${suffix},Belum Aktif,,,2022,,,`));
    const [pending] = await sql<{ voter_id: number }>("SELECT voter_id FROM election_voters WHERE nim = $1", [`0289${suffix}`]);
    expect((await api(admin, "POST", `/admin/voters/${pending.voter_id}/reset-code`)).status).toBe(201);
    if (before) await sql(before);

    const untouched = ["election_voters", "voter_status", "user_accounts", "user_sessions", "account_tokens", "votes", "tps_checkins"];
    const kept = Object.entries(await snapshot()).filter(([t]) => untouched.includes(t));
    const [voted] = await sql<{ nim: string }>("SELECT nim FROM election_voters WHERE election_id = 1 AND voter_id = 1");
    const name = `Nama ${suffix}`;
    const r = await importRoll(admin, OPEN, csv(...[voted.nim, blocked.nim, `0289${suffix}`].map((nim) => `${nim},${name},,,2022,,,`)));
    expect(r.commit.status, r.commit.text).toBe(200);
    expect(r.commit.body.data.summary).toMatchObject({ new_voters: 0, updated_voters: 3, new_accounts: 0, rejected_rows: 0 });
    expect(Object.entries(await snapshot()).filter(([t]) => untouched.includes(t))).toEqual(kept);
    expect(await sql("SELECT DISTINCT name FROM voters WHERE nim = ANY($1::text[])", [[voted.nim, blocked.nim, `0289${suffix}`]])).toEqual([{ name }]);
    expect(await sql("SELECT voter_id, has_voted, is_eligible FROM voter_status WHERE election_id = 1 AND voter_id IN (1, 3) ORDER BY 1")).toEqual([
      { voter_id: 1, has_voted: true, is_eligible: true },
      { voter_id: 3, has_voted: false, is_eligible: false },
    ]);
    expect(await tally()).toEqual({ 1: 1 });
    await resetVotes();
  });
});

describe("the upload", () => {
  test("no endpoint of the import answers a non-admin", async () => {
    // The blacklisting above ended the lecturer's session.
    for (const [role, a] of Object.entries(TARGET_SEED.accounts)) cookies[role] = await sessionCookie(a.id);
    for (const [method, action] of [["POST", "upload-url"], ["POST", "preview"], ["POST", "commit"], ["GET", "template"]]) {
      expect((await api(null, method, importPath(OPEN, action), method === "POST" ? {} : undefined)).status, action).toBe(401);
      for (const role of ["STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR"]) {
        expect((await api(cookies[role], method, importPath(OPEN, action), method === "POST" ? {} : undefined)).status, `${role} ${action}`).toBe(403);
      }
    }
  });

  test("the URL works for its own random path only, for CSV up to 10 MB", async () => {
    const signed = await api(admin, "POST", importPath(OPEN, "upload-url"));
    expect(signed.status).toBe(201);
    const { upload_url: url, path } = signed.body.data;
    expect(path).toMatch(/^elections\/1\/[0-9a-f-]{36}\.csv$/);
    const put = (to: string, body: string | Uint8Array, type = "text/csv") => fetch(to, { method: "PUT", headers: { "content-type": type }, body: body as BodyInit });
    for (const other of ["elections/2/x.csv", "elections/1/x.csv", "elections/2/" + path.slice(12)]) expect((await put(url.replace(path, other), "x")).ok, other).toBe(false);
    expect((await put(url, "x", "application/vnd.ms-excel")).ok).toBe(false);
    expect((await (await put(url, new Uint8Array(10 * 1024 * 1024 + 1))).json()).statusCode).toBe("413");
    expect(await stored()).toEqual([]);
    expect((await put(url, csv("1,A,,,2022,,,"))).ok).toBe(true);
    expect((await put(url, "x")).ok, "a second upload to the same path").toBe(false);
  });

  test("a path of another election, or none of ours, is refused and its object is left alone", async () => {
    const path = await upload(admin, OPEN, csv("028800,A,,,2022,,,"));
    const hash = "0".repeat(64);
    for (const p of [path, "../" + path, "elections/2/../1/x.csv", "elections/2/x.csv", "", undefined]) {
      expect(await api(admin, "POST", importPath(NOT_OPEN, "preview"), { path: p }), String(p)).toMatchObject({ status: 400, body: { code: "VALIDATION_ERROR" } });
      expect(await api(admin, "POST", importPath(NOT_OPEN, "commit"), { path: p, content_hash: hash }), String(p)).toMatchObject({ status: 400 });
    }
    expect(await api(admin, "POST", importPath(OPEN, "commit"), { path })).toMatchObject({ status: 400, body: { details: { field: "content_hash" } } });
    expect(await stored()).toEqual([`pemira-imports/${path}`]);
  });

  test("the template", async () => {
    const res = await dispatch(`http://localhost/api/v1${importPath(OPEN, "template")}`, { headers: { cookie: admin } });
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toContain("template-dpt.csv");
    expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("\ufeffnim;name;faculty;study_program;cohort_year;email;phone;voter_type\r\n");
  });
});
