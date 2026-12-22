/**
 * The voter roll in the browser: adding a voter and the XLSX export (plan step 26), the import API's refusals (step
 * 28), and the import wizard up to a ballot cast by an imported voter (step 30). docs/import-format.md.
 */
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import fs from "node:fs";
import pg from "pg";
import { ROLL_ADVISORY_LOCK_NAMESPACE } from "../../../src/server/locks";
import { ELECTION_ID, asAccount, accounts, apiLogin, goInApp, loginAdmin, loginVoter, sql, storedObjects } from "../support/helpers";
import { requestLog, urls } from "../support/stack-next";
import { readXlsxRows, unzip } from "../support/xlsx";

const HEADER = "nim,name,faculty,study_program,cohort_year,email,phone,voter_type";
const csv = (...rows: string[]) => [HEADER, ...rows].join("\n") + "\n";
const IMPORT_BUCKET = "pemira-imports";
const MB = 1024 * 1024;

/** Every voter this spec creates has a NIM of its own range; the seed has none there. */
const MINE = "nim LIKE '299%'";
const mine = () => sql(`SELECT nim FROM voters WHERE ${MINE} ORDER BY nim`).map((r) => r[0]);
const rollRow = (nim: string) =>
  sql(`SELECT ev.status, vs.is_eligible, vs.has_voted, ua.activated_at IS NOT NULL, ua.password_hash IS NOT NULL, s.id IS NOT NULL
         FROM voters v JOIN election_voters ev ON ev.voter_id = v.id AND ev.election_id = ${ELECTION_ID}
         JOIN voter_status vs ON vs.voter_id = v.id AND vs.election_id = ev.election_id
         JOIN user_accounts ua ON ua.voter_id = v.id JOIN students s ON s.id = v.student_id WHERE v.nim = '${nim}'`)[0];
/** On the roll, eligible, not voted; an account that is not active and has no password; an identity row. */
const ENROLLED = ["t", "f", "f", "f", "t"];

test.skip(!!process.env.E2E_BASE_URL, "needs the request log and the database of the local stack");

// Later specs count voters and unactivated accounts, and a recorded vote locks the candidates: back to the seed.
test.beforeAll(() => {
  expect(mine()).toEqual([]);
  expect(sql(`SELECT count(*) FROM votes WHERE election_id = ${ELECTION_ID}`)[0][0]).toBe("0");
});
test.afterEach(() => {
  const ids = `(SELECT id FROM voters WHERE ${MINE})`;
  sql(`BEGIN;
    DELETE FROM votes WHERE election_id = ${ELECTION_ID};
    DELETE FROM voter_status WHERE voter_id IN ${ids};
    DELETE FROM election_voters WHERE voter_id IN ${ids};
    DELETE FROM user_accounts WHERE voter_id IN ${ids};
    DELETE FROM voters WHERE ${MINE};
    DELETE FROM students WHERE ${MINE};
    UPDATE voter_status SET digital_signature_path = NULL WHERE election_id = ${ELECTION_ID};
    COMMIT`);
});

test.describe("add a voter and export the roll", () => {
  const field = (page: Page, label: string) => page.locator(`.form-field:has(> label:text-is("${label}")) :is(input,select)`).first();

  test("add a voter in the UI, then export the DPT as XLSX and find it in the file", async ({ page }) => {
    const [NIM, NAME] = ["2990000201", "Pemilih Tambah E2E"];
    sql(`UPDATE voter_status SET digital_signature_path = '${ELECTION_ID}/e2e.png' WHERE election_id = ${ELECTION_ID} AND voter_id = 1`);
    await loginAdmin(page);
    await goInApp(page, "/admin/dpt");
    await goInApp(page, "/admin/dpt/tambah");

    await field(page, "NIM *").fill(NIM);
    await field(page, "Nama Lengkap *").fill(NAME);
    await field(page, "Email").fill("tambah.e2e@example.test");
    await field(page, "Fakultas / Unit *").fill("Fakultas Contoh Teknik");
    await field(page, "Program Studi *").fill("Teknik Contoh Informatika");
    await field(page, "Semester *").selectOption({ index: 1 });
    await field(page, "Status Verifikasi *").selectOption("VERIFIED");
    await page.getByRole("button", { name: "Simpan Pemilih" }).click();
    await expect(page).toHaveURL(/\/admin\/dpt$/);
    await expect(page.getByText(NAME).first()).toBeVisible();
    expect(rollRow(NIM)).toEqual(["VERIFIED", ...ENROLLED]);

    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export Data" }).click()]);
    expect(download.suggestedFilename()).toMatch(/^DPT_1_\d{4}-\d{2}-\d{2}\.xlsx$/);
    const bytes = fs.readFileSync(await download.path());
    expect([...unzip(bytes).keys()].filter((name) => name.includes("media"))).toEqual([]); // no signature images

    const [header, ...rows] = readXlsxRows(bytes);
    expect(header.slice(0, 3)).toEqual(["No", "NIM", "Nama"]);
    const column = (name: string) => new Map(rows.map((r) => [r[header.indexOf("NIM")], r[header.indexOf(name)]]));
    // Every voter of the election is in the sheet, including the one just added.
    const dbNims = sql(`SELECT nim FROM election_voters WHERE election_id = ${ELECTION_ID} ORDER BY nim`).map((r) => r[0]);
    expect([...column("NIM").keys()].sort()).toEqual(dbNims);
    expect(column("Nama").get(NIM)).toBe(NAME);
    expect(column("Nama").get(accounts.voterOnline)).toBe("Mahasiswa Contoh Satu");
    expect([column("Tanda Tangan").get(accounts.voterOnline), column("Tanda Tangan").get(NIM)]).toEqual(["Ya", "Tidak"]);
  });

  test("export requires an admin session (401 anonymous, 403 voter)", async ({ request }) => {
    const url = `/api/v1/admin/elections/${ELECTION_ID}/voters/export`;
    expect((await request.get(url)).status()).toBe(401);
    await apiLogin(request, accounts.lecturer);
    expect((await request.get(url)).status()).toBe(403);
  });
});

test.describe("import API: signed upload, preview, commit", () => {
  const api = `/api/v1/admin/elections/${ELECTION_ID}/voters/import`;
  const post = async (request: APIRequestContext, action: string, data: object = {}) => request.post(`${api}/${action}`, { headers: await asAccount(request), data });

  async function upload(request: APIRequestContext, content: string): Promise<string> {
    const signed = await post(request, "upload-url");
    expect(signed.status()).toBe(201);
    const { path, upload_url, content_type } = (await signed.json()).data;
    expect((await fetch(upload_url, { method: "PUT", headers: { "content-type": content_type }, body: content })).status).toBe(200);
    return path;
  }
  const previewOf = async (request: APIRequestContext, content: string) => {
    const path = await upload(request, content);
    return { path, res: await post(request, "preview", { path }) };
  };

  test("a missing path, and a path of another election, are a 400", async ({ request }) => {
    await apiLogin(request, accounts.admin);
    const path = await upload(request, csv("2990000301,X,Y,Z,2024,,,"));
    for (const data of [{}, { path: path.replace(`elections/${ELECTION_ID}/`, "elections/2/") }]) {
      const res = await post(request, "preview", data);
      expect(res.status()).toBe(400);
      expect((await res.json()).code).toBe("VALIDATION_ERROR");
    }
    expect((await post(request, "commit", { path })).status()).toBe(400); // no hash: nothing was previewed
  });

  test("a CSV missing a required column is a 422 naming the column, and the upload is gone", async ({ request }) => {
    await apiLogin(request, accounts.admin);
    const { path, res } = await previewOf(request, "nim,name,faculty,study_program\n2990000301,X,Y,Z\n");
    expect(res.status()).toBe(422);
    expect(await res.json()).toMatchObject({ code: "IMPORT_HEADER", message: expect.stringContaining("cohort_year") });
    expect((await storedObjects()).map((o) => o.path)).not.toContain(`${IMPORT_BUCKET}/${path}`);
  });

  test("a non-numeric cohort_year refuses its row, with the reason", async ({ request }) => {
    await apiLogin(request, accounts.admin);
    const { res } = await previewOf(request, csv("2990000301,X,Y,Z,abcd,,,", "2990000302,X,Y,Z,2024,,,"));
    expect(res.status()).toBe(200);
    expect((await res.json()).data).toMatchObject({
      summary: { new_voters: 1, rejected_rows: 1 },
      rejected_rows: [{ row: 2, nim: "2990000301", reasons: ["COHORT_INVALID"] }],
      reasons: { COHORT_INVALID: expect.stringContaining("cohort_year") },
    });
  });

  test("anonymous and voter callers are refused on every endpoint", async ({ request }) => {
    const all = async () => [(await request.get(`${api}/template`)).status(), ...(await Promise.all(["upload-url", "preview", "commit"].map((a) => post(request, a)))).map((r) => r.status())];
    expect(await all()).toEqual([401, 401, 401, 401]);
    await apiLogin(request, accounts.lecturer);
    expect(await all()).toEqual([403, 403, 403, 403]);
  });

  test("a valid CSV imports its voters and they appear in the export; another hash than the previewed one is a 409", async ({ request }) => {
    await apiLogin(request, accounts.admin);
    const file = csv("2990000301,Impor Satu,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,i1@example.test,,", "2990000302,Impor Dua,Fakultas Contoh Ekonomi,Manajemen Contoh,2024,,,");
    const changed = await previewOf(request, file);
    const res = await post(request, "commit", { path: changed.path, content_hash: "0".repeat(64) });
    expect([res.status(), (await res.json()).code]).toEqual([409, "IMPORT_CHANGED"]);
    expect(mine()).toEqual([]);

    const { path, res: preview } = await previewOf(request, file);
    const { content_hash } = (await preview.json()).data;
    expect(mine()).toEqual([]);
    const commit = await post(request, "commit", { path, content_hash });
    expect(commit.status()).toBe(200);
    expect((await commit.json()).data.summary).toMatchObject({ new_voters: 2, rejected_rows: 0 });
    expect(mine()).toEqual(["2990000301", "2990000302"]);
    const sheet = readXlsxRows(await (await request.get(`/api/v1/admin/elections/${ELECTION_ID}/voters/export`)).body());
    expect(sheet.map((r) => r[1])).toEqual(expect.arrayContaining(["2990000301", "2990000302"]));
  });
});

test.describe("import wizard", () => {
  const file = (content: string | Buffer, mimeType = "text/csv") => ({ name: "dpt.csv", mimeType, buffer: Buffer.from(content) });
  const stat = (page: Page, label: string) => page.locator(".import-summary div", { has: page.getByText(label, { exact: true }) }).locator("dd");

  async function check(page: Page, chosen: ReturnType<typeof file>) {
    await page.getByLabel("Berkas CSV").setInputFiles(chosen);
    await expect(page.getByText("Berkas dipilih: dpt.csv")).toBeVisible();
    await page.getByRole("button", { name: "Unggah dan Periksa" }).click();
    await expect(page.getByRole("heading", { name: "Pratinjau" })).toBeVisible({ timeout: 60_000 });
  }

  test("import a roll the browser calls a spreadsheet, issue codes, activate one voter, sign in and vote", async ({ page, browser }) => {
    test.setTimeout(120_000);
    const [NIM, OTHER] = ["2990000401", "2990000402"];
    await loginAdmin(page);
    await goInApp(page, "/admin/dpt/import");

    const [template] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Unduh Template CSV" }).click()]);
    expect(template.suggestedFilename()).toBe("template-dpt.csv");
    const header = fs.readFileSync(await template.path(), "utf8");
    expect(header).toBe(`\ufeff${HEADER.replaceAll(",", ";")}\r\n`);

    // The template as Excel saves it, and the type Windows with Excel gives a .csv.
    const roll = `${header}${NIM};Impor Satu;Fakultas Contoh Teknik;Teknik Contoh Informatika;2024;;;\r\n${OTHER};Impor Dua;Fakultas Contoh Ekonomi;Manajemen Contoh;2024;;;\r\n`;
    const put = page.waitForRequest((r) => r.method() === "PUT");
    await check(page, file(roll, "application/vnd.ms-excel"));
    const sent = await put;
    expect(new URL(sent.url()).origin).toBe(urls.storage);
    expect(await sent.headerValue("content-type")).toBe("text/csv");
    expect(await sent.headerValue("cookie")).toBeNull();

    await expect(stat(page, "Pemilih baru")).toHaveText("2");
    await expect(stat(page, "Baris ditolak")).toHaveText("0");
    expect(mine()).toEqual([]);
    await page.getByRole("button", { name: "Impor Sekarang" }).click();
    await page.getByRole("button", { name: "Ya, Impor" }).click();
    await expect(page.getByRole("heading", { name: "Hasil Impor" })).toBeVisible();
    await expect(stat(page, "Pemilih baru")).toHaveText("2");
    expect(rollRow(NIM)).toEqual(["PENDING", ...ENROLLED]);
    const uploaded = decodeURIComponent(new URL(sent.url()).pathname).split("/upload/sign/")[1];
    expect(uploaded).toMatch(new RegExp(`^${IMPORT_BUCKET}/elections/${ELECTION_ID}/`));
    expect((await storedObjects()).map((o) => o.path)).not.toContain(uploaded);

    // The offer after the import leads to the codes.
    await page.getByRole("button", { name: "Lanjut ke Kode Aktivasi" }).click();
    await expect(page).toHaveURL(/\/admin\/dpt$/);
    await expect(page.getByText("Impor Satu").first()).toBeVisible();
    await page.getByRole("button", { name: "Terbitkan Kode" }).click();
    await expect(page.getByText("2 pemilih di seluruh DPT pemilu ini belum aktif dan belum memegang kode.")).toBeVisible();
    await page.getByRole("button", { name: "Terbitkan", exact: true }).click();
    await expect(page.getByText("2 kode diterbitkan.")).toBeVisible();
    const [codes] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Unduh CSV" }).click()]);
    const link = fs.readFileSync(await codes.path(), "utf8").match(/https?:\/\/[^"]+/g)!.find((l) => l.includes(NIM))!;

    const phone = await browser.newContext();
    try {
      const voter = await phone.newPage();
      await voter.goto(link);
      await voter.locator('input[name="newPassword"]').fill("sandi-impor-1");
      await voter.locator('input[name="confirmPassword"]').fill("sandi-impor-1");
      await voter.getByRole("button", { name: "Simpan Password" }).click();
      await expect(voter.getByText("Password berhasil disimpan")).toBeVisible();
      await loginVoter(voter, NIM, "sandi-impor-1");
      await voter.goto("/voting");
      await voter.locator(".kandidat-voting-card").first().click();
      await voter.getByLabel("Saya menyatakan pilihan ini benar dan sadar.").check();
      const cast = voter.waitForResponse((r) => r.url().endsWith("/api/v1/voting/online/cast"));
      await voter.getByRole("button", { name: "LANJUT KE TTD" }).click();
      expect((await cast).status()).toBe(200);
      await expect(voter.getByRole("heading", { name: "Tanda Tangan Digital" })).toBeVisible();
    } finally {
      await phone.close();
    }
    expect(rollRow(NIM)).toEqual(["PENDING", "t", "t", "t", "t", "t"]);
    expect(rollRow(OTHER)).toEqual(["PENDING", ...ENROLLED]);
    expect(sql(`SELECT count(*) FROM votes WHERE election_id = ${ELECTION_ID}`)[0][0]).toBe("1");
  });

  test("a file with errors shows each rejected row, line breaks and overwritten voters, and commits nothing until confirmed", async ({ page }) => {
    // Known from election 2 only: an import into election 1 overwrites the data both share.
    sql(`WITH v AS (INSERT INTO voters (nim, name, voter_type, cohort_year) VALUES ('2990000509', 'Nama Lama', 'STUDENT', 2020) RETURNING id, nim)
         INSERT INTO election_voters (election_id, voter_id, nim) SELECT 2, id, nim FROM v`);
    const state = () => sql(`SELECT v.nim, v.name, ev.election_id FROM voters v LEFT JOIN election_voters ev ON ev.voter_id = v.id WHERE v.${MINE} ORDER BY 1, 3`);
    const before = state();
    const commits = () => requestLog().filter((r) => r.url.endsWith("/voters/import/commit")).length;
    const commitsBefore = commits();
    await loginAdmin(page);
    await goInApp(page, "/admin/dpt/import");
    await check(
      page,
      file(
        csv(
          "2990000501,Baik,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,", // 2
          "2990000502,,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,", // 3
          '"2,02E+09",Rusak,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,', // 4
          "2990000503,Kembar A,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,sama@example.test,,", // 5
          "2990000504,Kembar B,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,sama@example.test,,", // 6
          "admin.fixture,Admin,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,", // 7
          "2990000505,Email Admin,Fakultas Contoh Teknik,Teknik Contoh Informatika,20x4,admin@example.test,,", // 8
          '2990000506,"Dua\nBaris",Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,', // 9
          "2990000509,Nama Baru,Fakultas Contoh Teknik,Teknik Contoh Informatika,2020,,,", // 10
        ),
      ),
    );

    const rejected = page.getByRole("region", { name: "Baris yang ditolak" }).locator("tbody tr");
    const expected: [string, string, string[]][] = [
      ["3", "2990000502", ["name wajib diisi."]],
      ["4", "2,02E+09", ["notasi ilmiah"]],
      ["5", "2990000503", ["email yang sama dipakai lebih dari satu pemilih"]],
      ["6", "2990000504", ["email yang sama dipakai lebih dari satu pemilih"]],
      ["7", "admin.fixture", ["sudah menjadi username akun lain"]],
      ["8", "2990000505", ["tahun empat angka", "email sudah digunakan akun lain"]],
    ];
    await expect(rejected).toHaveCount(expected.length);
    for (const [i, [row, nim, reasons]] of expected.entries()) {
      await expect(rejected.nth(i).locator("td").nth(0)).toHaveText(row);
      await expect(rejected.nth(i).locator("td").nth(1)).toHaveText(nim);
      for (const reason of reasons) await expect(rejected.nth(i).locator("td").nth(2)).toContainText(reason);
    }
    await expect(page.getByRole("region", { name: "Baris dengan ganti baris di dalam sel" })).toContainText("Baris 9");
    const overwritten = page.getByRole("region", { name: "Data pemilih dari pemilu lain yang ditimpa" });
    await expect(overwritten).toContainText("Data 1 pemilih dari pemilu lain akan ditimpa");
    await expect(overwritten).toContainText("Nama: Nama Lama → Nama Baru");

    // Neither the preview nor a cancelled confirmation writes anything.
    expect(state()).toEqual(before);
    await page.getByRole("button", { name: "Impor Sekarang" }).click();
    await expect(page.getByText("6 baris yang ditolak tidak diimpor.")).toBeVisible();
    await page.getByRole("button", { name: "Batal", exact: true }).click();
    expect(state()).toEqual(before);
    expect(commits()).toBe(commitsBefore);

    await page.getByRole("button", { name: "Impor Sekarang" }).click();
    await page.getByRole("button", { name: "Ya, Impor" }).click();
    await expect(page.getByRole("heading", { name: "Hasil Impor" })).toBeVisible();
    await expect(rejected).toHaveCount(expected.length);
    await expect(overwritten).toContainText("Data 1 pemilih dari pemilu lain ditimpa");
    expect(state()).toEqual([
      ["2990000501", "Baik", "1"],
      ["2990000506", "Dua Baris", "1"],
      ["2990000509", "Nama Baru", "1"],
      ["2990000509", "Nama Baru", "2"],
    ]);
  });
  test("while another import holds the roll: 503 IMPORT_BUSY is explained, nothing is imported, and the same file can be sent again", async ({ page }) => {
    test.setTimeout(90_000);
    await loginAdmin(page);
    await goInApp(page, "/admin/dpt/import");
    await check(page, file(csv("2990000601,Tunggu,Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,,,")));
    const other = new pg.Client({ connectionString: urls.database });
    await other.connect();
    try {
      await other.query("SELECT pg_advisory_lock($1::int4, $2::int4)", [ROLL_ADVISORY_LOCK_NAMESPACE, ELECTION_ID]);
      const answer = page.waitForResponse((r) => r.url().endsWith("/voters/import/commit"), { timeout: 40_000 });
      await page.getByRole("button", { name: "Impor Sekarang" }).click();
      await page.getByRole("button", { name: "Ya, Impor" }).click();
      const busy = await answer;
      expect([busy.status(), (await busy.json()).code]).toEqual([503, "IMPORT_BUSY"]);
      await expect(page.getByRole("alert").filter({ hasText: "Tidak ada yang diimpor" })).toContainText("Coba lagi setelah 30 detik.");
      expect(mine()).toEqual([]);
    } finally {
      await other.end();
    }
    await page.getByRole("button", { name: "Unggah dan Periksa" }).click();
    await page.getByRole("button", { name: "Impor Sekarang" }).click();
    await page.getByRole("button", { name: "Ya, Impor" }).click();
    await expect(page.getByRole("heading", { name: "Hasil Impor" })).toBeVisible();
    expect(mine()).toEqual(["2990000601"]);
  });

  test("a 10 MB file goes from the browser to storage, not through a function", async ({ page }) => {
    test.setTimeout(120_000);
    // 20,000 voters and exactly 10 MB, the two limits; the padding is in a column the import ignores.
    const lines = Array.from({ length: 20_000 }, (_, i) => `299${String(1_000_000 + i)},Pemilih ${i},Fakultas Contoh Teknik,Teknik Contoh Informatika,2024,`);
    const head = "nim,name,faculty,study_program,cohort_year,catatan\n";
    const missing = 10 * MB - head.length - lines.reduce((n, l) => n + l.length + 1, 0);
    const each = Math.floor(missing / lines.length);
    const content = head + lines.map((l, i) => l + "x".repeat(i === 0 ? missing - each * (lines.length - 1) : each)).join("\n") + "\n";
    expect(Buffer.byteLength(content)).toBe(10 * MB);

    await loginAdmin(page);
    await goInApp(page, "/admin/dpt/import");
    const logged = requestLog().length;
    const requests: { method: string; origin: string; path: string }[] = [];
    page.on("request", (r) => {
      const u = new URL(r.url());
      requests.push({ method: r.method(), origin: u.origin, path: u.pathname });
    });
    await check(page, file(content));
    await expect(stat(page, "Pemilih baru")).toHaveText("20.000");
    await expect(page.getByText("Kolom yang diabaikan: catatan")).toBeVisible();

    // The browser sent one PUT, to storage, and all of the file arrived there.
    const puts = requests.filter((r) => r.method === "PUT");
    expect(puts.map((r) => r.origin)).toEqual([urls.storage]);
    const key = puts[0].path.split("/upload/sign/")[1];
    expect(await storedObjects()).toContainEqual(expect.objectContaining({ path: key, bytes: 10 * MB, contentType: "text/csv" }));
    // The server's own log: the two small requests of the import, and no body anywhere near a file.
    const received = requestLog().slice(logged);
    const imports = received.filter((r) => r.method !== "GET" && r.url.includes("/voters/import/"));
    expect(imports.map((r) => r.url.split("/import/")[1])).toEqual(["upload-url", "preview"]);
    expect(imports[1].length).toBeGreaterThan(0); // the log does record sizes: this one is the path
    expect(received.filter((r) => r.chunked)).toEqual([]);
    expect(Math.max(...received.map((r) => r.length))).toBeLessThan(1024);
    expect(mine()).toEqual([]);
  });
});
