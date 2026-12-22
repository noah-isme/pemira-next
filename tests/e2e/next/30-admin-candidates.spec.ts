/**
 * Admin candidates and media (plan step 25), against the Next-mode stack with cookie sessions: create, edit,
 * publish and unpublish, profile and gallery media, byte-identical downloads, delete, and the refusals once
 * voting has opened as the pages show them. No candidate QR (not ported, Q6).
 *
 * Seeds directly (tests/e2e/README.md): the admin account and election 1 of the target seed. Election 1 is put
 * before its voting window for the cases that need it, opened again for the refusals, and restored afterwards
 * (its candidates created here are removed).
 */
import { expect, test, type Page } from "@playwright/test";
import { ELECTION_ID, asAccount, accounts, apiLogin, goInApp, loginAdmin, makePng, sql, storedObjects } from "../support/helpers";

const API = `/api/v1/admin/elections/${ELECTION_ID}/candidates`;
const NAME = "Calon Empat E2E - Wakil Empat";
const DRAFT_NAME = "Calon Hapus E2E";
const LOCKED_DELETE = "Pemungutan suara sudah dibuka: kandidat tidak dapat dihapus.";
const LOCKED_STATUS = "Pemungutan suara sudah dibuka: status kandidat yang dihitung tidak dapat diubah.";
const LOCKED_UNPUBLISH = "Pemungutan suara sudah dibuka: publikasi kandidat tidak dapat dibatalkan.";

/** Binary content with every byte value, so any re-encoding or text conversion on the way shows. */
const makePdf = (seed: number) =>
  Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 7 + seed) % 256)), Buffer.from("\n%%EOF\n")]);

const files = {
  photo: makePng(64, 64, [30, 120, 200]),
  photo2: makePng(80, 80, [200, 40, 40]),
  poster: makePng(120, 90, [20, 180, 90]),
  poster2: makePng(90, 120, [250, 200, 0]),
  pdf: makePdf(3),
};
const png = (name: string, buffer: Buffer) => ({ name, mimeType: "image/png", buffer });
const pdf = (name: string, buffer: Buffer) => ({ name, mimeType: "application/pdf", buffer });

// ------------------------------------------------------------------------------------------------ database

const candidate = (name: string) => {
  const rows = sql(
    `SELECT id, status, number, COALESCE(tagline,''), COALESCE(short_bio,''), COALESCE(vision,''), COALESCE(photo_url,''),
            COALESCE(photo_media_id::text,''), (deleted_at IS NOT NULL)
       FROM candidates WHERE election_id = ${ELECTION_ID} AND name = '${name}'`,
  );
  expect(rows.length, `one candidate row named ${name}`).toBe(1);
  const [id, status, number, tagline, shortBio, vision, photoUrl, photoMediaId, deleted] = rows[0];
  return { id: Number(id), status, number: Number(number), tagline, shortBio, vision, photoUrl, photoMediaId, deleted: deleted === "t" };
};

const mediaRows = (candidateId: number) =>
  sql(
    `SELECT id, slot, storage_path, size_bytes, content_type FROM candidate_media WHERE candidate_id = ${candidateId} ORDER BY created_at, id`,
  ).map(([id, slot, path, size, contentType]) => ({ id, slot, path, size: Number(size), contentType }));

const mediaOfSlot = (candidateId: number, slot: string) => mediaRows(candidateId).filter((m) => m.slot === slot);

// ------------------------------------------------------------------------------------------------ browser

/** The bytes a page gets from a URL it shows (a blob: URL of a preview, a proxy route or a storage URL). */
async function bytesInPage(page: Page, url: string): Promise<Buffer> {
  const base64 = await page.evaluate(async (u) => {
    const res = await fetch(u);
    if (!res.ok) throw new Error(`GET ${u}: ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }, url);
  return Buffer.from(base64, "base64");
}

const expectSameBytes = (actual: Buffer, expected: Buffer, what: string) => {
  expect(actual.length, `${what}: size`).toBe(expected.length);
  expect(actual.equals(expected), `${what}: bytes`).toBe(true);
};

async function openList(page: Page) {
  await loginAdmin(page);
  await goInApp(page, "/admin/kandidat");
  await expect(row(page, "Calon Satu")).toBeVisible();
}

const row = (page: Page, name: string) => page.locator(".candidates-table tbody tr").filter({ hasText: name });
const popup = (page: Page) => page.locator(".popup-modal");
const inPopup = (page: Page, name: string) => popup(page).getByRole("button", { name, exact: true });
const next = (page: Page) => page.getByRole("button", { name: "Simpan & Lanjut" }).click();
const goStep = (page: Page, label: string) => page.locator(".wizard-step").filter({ hasText: label }).click();
/** The upload box of the wizard with the given title. */
const box = (page: Page, title: string) => page.locator(".upload-box").filter({ has: page.getByText(title, { exact: true }) });
const galleryImages = (page: Page) => box(page, "Foto Tambahan (opsional)").locator(".media-item img");
const profileImage = (page: Page) => page.locator(".photo-preview img");
const pdfLink = (page: Page) => box(page, "Upload PDF Visi & Misi").getByRole("link", { name: "Lihat Dokumen" });

/** Opens the edit page from the list and waits until the stored candidate (with its media) is in the form. */
async function editFromList(page: Page, name: string, id: number) {
  await row(page, name).getByRole("button", { name: "Edit" }).click();
  await expect(page).toHaveURL((u) => u.pathname === `/admin/kandidat/${id}/edit`);
  await expect(page.getByLabel("Nama Kandidat *")).toHaveValue(name);
}

/** Step 5: consent, publish, confirm; ends on the list. */
async function publish(page: Page) {
  await goStep(page, "Video & Review");
  await page.getByLabel("Data sudah dicek dan disetujui panitia.").check();
  await page.getByRole("button", { name: "Publish Kandidat" }).click();
  await inPopup(page, "Publikasikan").click();
  await expect(page).toHaveURL(/\/admin\/kandidat$/);
}

const publicNames = async (page: Page) => {
  const res = await page.request.get(`/api/v1/elections/${ELECTION_ID}/candidates`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { data: { items: { name: string }[] } }).data.items.map((i) => i.name);
};

// ------------------------------------------------------------------------------------------------ election

let original: string[];

const setVotingWindow = (status: string, start: string, end: string) =>
  sql(`UPDATE elections SET status = '${status}', voting_start_at = ${start}, voting_end_at = ${end}, admin_closed_at = NULL WHERE id = ${ELECTION_ID}`);

test.beforeAll(() => {
  original = sql(`SELECT status, voting_start_at, voting_end_at, current_phase FROM elections WHERE id = ${ELECTION_ID}`)[0];
  expect(original[0]).toBe("VOTING_OPEN");
  setVotingWindow("CAMPAIGN", "now() + interval '1 day'", "now() + interval '2 days'");
});

test.afterAll(() => {
  const [status, start, end, phase] = original;
  sql(`DELETE FROM candidates WHERE election_id = ${ELECTION_ID} AND name IN ('${NAME}', '${DRAFT_NAME}')`);
  sql(
    `UPDATE elections SET status = '${status}', voting_start_at = '${start}', voting_end_at = '${end}', current_phase = '${phase}', admin_closed_at = NULL WHERE id = ${ELECTION_ID}`,
  );
});

// ------------------------------------------------------------------------------------------------ refused input

test("wizard validation: each step refuses missing data, and a number already in use", async ({ page }) => {
  await openList(page);
  await page.getByRole("button", { name: "+ Tambah Kandidat" }).click();
  await next(page);
  await expect(page.getByText("Nama kandidat wajib diisi.")).toBeVisible();
  await page.getByLabel("Nama Kandidat *").fill("Tanpa Nomor");
  await next(page);
  await expect(page.getByText("Nomor urut wajib diisi.")).toBeVisible();
  await page.getByLabel("Nomor Urut *").fill("1");
  await next(page);
  await expect(page.locator(".alert")).toHaveText("Nomor urut sudah digunakan kandidat lain.");
  await page.getByLabel("Nomor Urut *").fill("9");
  await next(page);
  await expect(page.getByText("Fakultas dan prodi wajib diisi.")).toBeVisible();
  await page.getByLabel("Fakultas *").fill("F");
  await page.getByLabel("Program Studi *").fill("P");
  await next(page);
  await next(page);
  await expect(page.getByRole("heading", { name: "Visi besar dan misi" })).toBeVisible();
  await next(page);
  await expect(page.getByText("Visi wajib diisi.")).toBeVisible();
  await goStep(page, "Program Kerja");
  await next(page);
  await expect(page.getByText("Minimal satu program kerja.")).toBeVisible();
  expect(sql(`SELECT count(*) FROM candidates WHERE election_id = ${ELECTION_ID}`)).toEqual([["3"]]);
});

test("the wizard refuses a file of the wrong type or over 3MB before sending it", async ({ page }) => {
  await openList(page);
  await page.getByRole("button", { name: "+ Tambah Kandidat" }).click();
  await goStep(page, "Profil & Media");
  const profile = box(page, "Foto Profil").locator('input[type="file"]');
  await profile.setInputFiles(pdf("bukan-foto.pdf", files.pdf));
  await expect(page.locator(".alert")).toHaveText("File harus berupa gambar.");
  await profile.setInputFiles(png("besar.png", Buffer.concat([files.photo, Buffer.alloc(3 * 1024 * 1024)])));
  await expect(page.locator(".alert")).toHaveText("Ukuran file maksimal 3MB.");
  await expect(profileImage(page)).toHaveCount(0);
  await goStep(page, "Video & Review");
  await box(page, "Upload PDF Visi & Misi").locator('input[type="file"]').setInputFiles(png("bukan.pdf.png", files.poster));
  await expect(page.locator(".alert")).toHaveText("Unggah dokumen PDF.");
  await expect(pdfLink(page)).toHaveCount(0);
});

test("API refuses candidate admin calls without a session (401) and with a voter session (403)", async ({ request }) => {
  const anon = await request.get(`/api/v1/admin/elections/${ELECTION_ID}/candidates`);
  expect(anon.status()).toBe(401);
  await apiLogin(request, accounts.lecturer);
  const forbidden = await request.get(`/api/v1/admin/elections/${ELECTION_ID}/candidates`);
  expect(forbidden.status()).toBe(403);
});

test("the edit page of a candidate in another active election shows its gallery after a page load", async ({ page }) => {
  const otherElection = 3; // the seed's election in VERIFICATION: no candidates of its own
  const name = "Calon Pemilu Lain E2E";
  sql(`UPDATE app_settings SET value = '${otherElection}' WHERE key = 'active_election_id'`);
  try {
    await loginAdmin(page);
    const created = await page.request.post(`/api/v1/admin/elections/${otherElection}/candidates`, { headers: await asAccount(page.request), data: { number: 1, name } });
    expect(created.status()).toBe(201);
    const { id } = (await created.json()) as { id: number };
    const uploaded = await page.request.post(`/api/v1/admin/candidates/${id}/media`, { headers: await asAccount(page.request), multipart: { file: png("p.png", files.poster) } });
    expect(uploaded.ok()).toBe(true);

    await page.goto(`/admin/kandidat/${id}/edit`);
    await expect(page.getByLabel("Nama Kandidat *")).toHaveValue(name);
    await goStep(page, "Profil & Media");
    await expect(galleryImages(page)).toHaveAttribute("src", /^blob:/);
  } finally {
    sql(`UPDATE app_settings SET value = '${ELECTION_ID}' WHERE key = 'active_election_id'`);
    sql(`DELETE FROM candidates WHERE election_id = ${otherElection} AND name = '${name}'`);
  }
});

// ------------------------------------------------------------------------------------------------ the flow

test.describe("one candidate from creation to the opened election", () => {
  test.describe.configure({ mode: "serial" });
  let id = 0;
  /** The media of the candidate as the admin last uploaded them. */
  const current = { photo: files.photo, gallery: [files.poster] };

  test("create with a profile photo, a gallery photo and a PDF, then publish", async ({ page }) => {
    await openList(page);
    await page.getByRole("button", { name: "+ Tambah Kandidat" }).click();

    await page.getByLabel("Nama Kandidat *").fill(NAME);
    await page.getByLabel("Nomor Urut *").fill("4");
    await page.getByLabel("Fakultas *").fill("Fakultas Contoh Teknik");
    await page.getByLabel("Program Studi *").fill("Teknik Contoh Informatika");
    await next(page);

    // A new candidate has no id yet: the files are uploaded when the candidate is saved.
    await page.getByLabel("Short Bio (maks 500 karakter)").fill("Bio singkat E2E");
    await box(page, "Foto Profil").locator('input[type="file"]').setInputFiles(png("foto.png", files.photo));
    await expect(profileImage(page)).toBeVisible();
    await box(page, "Foto Tambahan (opsional)").locator('input[type="file"]').setInputFiles(png("poster.png", files.poster));
    await expect(galleryImages(page)).toHaveCount(1);
    await next(page);

    await page.getByPlaceholder("Contoh: Kampus inklusif dan berdaya").fill("Visi E2E");
    await page.getByRole("button", { name: "+ Tambah Visi" }).click();
    await page.getByPlaceholder("Contoh: Meningkatkan fasilitas kampus").fill("Misi E2E");
    await page.getByRole("button", { name: "+ Tambah Misi" }).click();
    await next(page);

    await page.getByLabel("Judul Program Baru").fill("Program E2E");
    await page.getByRole("button", { name: "+ Tambah Program" }).click();
    await next(page);

    await box(page, "Upload PDF Visi & Misi").locator('input[type="file"]').setInputFiles(pdf("visi-misi.pdf", files.pdf));
    await expect(pdfLink(page)).toBeVisible();
    await page.getByRole("button", { name: "Publish Kandidat" }).click();
    await expect(page.getByText("Centang persetujuan sebelum publish.")).toBeVisible();
    await publish(page);
    await expect(row(page, NAME).locator(".status-chip")).toHaveText("Terpublikasi");

    // Publish writes APPROVED (the status results count; the public list shows APPROVED and PUBLISHED alike).
    const c = candidate(NAME);
    id = c.id;
    expect(c).toMatchObject({ status: "APPROVED", number: 4, shortBio: "Bio singkat E2E", vision: "Visi E2E", deleted: false });

    // The files are in the media bucket; the database holds their paths only.
    const media = mediaRows(id);
    expect(media.map((m) => [m.slot, m.contentType, m.size]).sort()).toEqual([
      ["pdf_visimisi", "application/pdf", files.pdf.length],
      ["poster", "image/png", files.poster.length],
      ["profile", "image/png", files.photo.length],
    ]);
    const stored = await storedObjects();
    for (const m of media) {
      expect(stored.filter((o) => o.path === `pemira/${m.path}` || o.path.endsWith(`/${m.path}`)), m.path).toEqual([
        expect.objectContaining({ bytes: m.size, contentType: m.contentType }),
      ]);
    }
    expect(c.photoMediaId).toBe(mediaOfSlot(id, "profile")[0].id);
    expect(c.photoUrl).toMatch(new RegExp(`/storage/v1/object/public/[^/]+/candidates/${id}/profile_[0-9a-f]+\\.png$`));
  });

  test("uploaded media is byte-identical on download", async ({ page }) => {
    await openList(page);
    const bySlot = { profile: files.photo, poster: files.poster, pdf_visimisi: files.pdf };
    for (const m of mediaRows(id)) {
      const res = await page.request.get(`/api/v1/admin/candidates/${id}/media/${m.id}`);
      expect(res.status(), m.slot).toBe(200);
      expect(res.headers()["content-type"]).toBe(m.contentType);
      expectSameBytes(await res.body(), bySlot[m.slot as keyof typeof bySlot], `admin download of ${m.slot}`);
    }
    for (const url of [`/api/v1/admin/candidates/${id}/media/profile`, `/api/v1/elections/${ELECTION_ID}/candidates/${id}/media/profile`]) {
      const res = await page.request.get(url);
      expect(res.status(), url).toBe(200);
      expectSameBytes(await res.body(), files.photo, url);
    }

    // What the edit page itself shows and links to.
    await editFromList(page, NAME, id);
    await goStep(page, "Profil & Media");
    expectSameBytes(await bytesInPage(page, (await profileImage(page).getAttribute("src"))!), files.photo, "edit page photo");
    await expect(galleryImages(page)).toHaveAttribute("src", /^blob:/);
    expectSameBytes(await bytesInPage(page, (await galleryImages(page).getAttribute("src"))!), files.poster, "edit page gallery photo");
    await goStep(page, "Video & Review");
    expectSameBytes(await bytesInPage(page, (await pdfLink(page).getAttribute("href"))!), files.pdf, "edit page PDF");
  });

  test("the published candidate is on the public page with the uploaded photo", async ({ page }) => {
    expect(await publicNames(page)).toContain(NAME);
    await page.goto("/kandidat");
    const photo = page.getByRole("img", { name: NAME });
    await expect(photo).toBeVisible();
    await expect.poll(() => photo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(64);
    expectSameBytes(await bytesInPage(page, (await photo.getAttribute("src"))!), files.photo, "public photo");
  });

  test("edit: change the text, replace the photo, add and remove gallery photos; it stays published", async ({ page }) => {
    const before = mediaRows(id);
    await openList(page);
    await editFromList(page, NAME, id);
    await page.getByLabel("Tagline (opsional)").fill("Tagline diubah");
    await next(page);
    await page.getByLabel("Short Bio (maks 500 karakter)").fill("Bio diubah");

    // An existing candidate: each file is sent as soon as it is chosen.
    await box(page, "Foto Profil").locator('input[type="file"]').setInputFiles(png("foto2.png", files.photo2));
    await expect.poll(() => mediaOfSlot(id, "profile")[0].size).toBe(files.photo2.length);
    await expect(galleryImages(page)).toHaveCount(1);
    await box(page, "Foto Tambahan (opsional)").locator('input[type="file"]').setInputFiles(png("poster2.png", files.poster2));
    await expect.poll(() => mediaOfSlot(id, "poster").length).toBe(2);
    await expect(galleryImages(page)).toHaveCount(2);
    await box(page, "Foto Tambahan (opsional)").locator(".media-item").first().getByRole("button", { name: "Hapus" }).click();
    await expect.poll(() => mediaOfSlot(id, "poster").length).toBe(1);
    await expect(galleryImages(page)).toHaveCount(1);
    current.photo = files.photo2;
    current.gallery = [files.poster2];

    await publish(page);
    expect(candidate(NAME)).toMatchObject({ status: "APPROVED", tagline: "Tagline diubah", shortBio: "Bio diubah", vision: "Visi E2E" });

    // The replaced and the removed file are gone from the bucket, and only those.
    const stored = (await storedObjects()).map((o) => o.path);
    const has = (path: string) => stored.some((s) => s.endsWith(`/${path}`));
    const after = mediaRows(id);
    for (const m of before) expect(has(m.path), `${m.slot} ${m.path}`).toBe(after.some((a) => a.id === m.id));
    for (const m of after) expect(has(m.path), `${m.slot} ${m.path}`).toBe(true);
    expect(after.map((m) => m.slot).sort()).toEqual(["pdf_visimisi", "poster", "profile"]);

    for (const [slot, expected] of [["profile", current.photo], ["poster", current.gallery[0]], ["pdf_visimisi", files.pdf]] as const) {
      const res = await page.request.get(`/api/v1/admin/candidates/${id}/media/${mediaOfSlot(id, slot)[0].id}`);
      expectSameBytes(await res.body(), expected, `download of ${slot} after the edit`);
    }
    const publicPhoto = await page.request.get(`/api/v1/elections/${ELECTION_ID}/candidates/${id}/media/profile`);
    expectSameBytes(await publicPhoto.body(), current.photo, "public photo after the replacement");
  });

  test("a file whose content is not what its name says is refused by the server, with the upload codes", async ({ page }) => {
    const before = mediaRows(id);
    const storedBefore = (await storedObjects()).length;
    await openList(page);
    await editFromList(page, NAME, id);
    await goStep(page, "Profil & Media");
    const text = Buffer.from("not an image");
    await box(page, "Foto Tambahan (opsional)").locator('input[type="file"]').setInputFiles(png("palsu.png", text));
    await expect(page.locator(".alert")).toHaveText("Gagal mengunggah media.");
    await box(page, "Foto Profil").locator('input[type="file"]').setInputFiles(png("palsu.png", text));
    await expect(page.locator(".alert")).toHaveText("Gagal mengunggah foto profil.");

    for (const [buffer, code] of [[text, "INVALID_FILE_TYPE"], [Buffer.concat([files.photo, Buffer.alloc(3 * 1024 * 1024)]), "FILE_TOO_LARGE"]] as const) {
      const res = await page.request.post(`/api/v1/admin/candidates/${id}/media/profile`, { headers: await asAccount(page.request), multipart: { file: png("x.png", buffer) } });
      expect(res.status(), code).toBe(422);
      expect((await res.json()).code).toBe(code);
    }
    expect(mediaRows(id)).toEqual(before);
    expect((await storedObjects()).length).toBe(storedBefore);
  });

  test("a reload of the edit page shows the saved values and media", async ({ page }) => {
    await openList(page);
    await editFromList(page, NAME, id);
    await page.reload();
    await expect(page.getByLabel("Tagline (opsional)")).toHaveValue("Tagline diubah");
    await goStep(page, "Profil & Media");
    await expect(page.getByLabel("Short Bio (maks 500 karakter)")).toHaveValue("Bio diubah");
    await expect(galleryImages(page)).toHaveAttribute("src", /^blob:/);
    expectSameBytes(await bytesInPage(page, (await galleryImages(page).getAttribute("src"))!), current.gallery[0], "gallery after reload");
  });

  test("the gallery is still shown when the candidate list answers after the candidate detail", async ({ page }) => {
    await openList(page);
    // Hold the list (the store's read) until the edit page has its detail, the order a slow list gives.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    await page.route(
      (u) => u.pathname === API,
      async (route) => {
        await held;
        await route.continue();
      },
    );
    const detail = page.waitForResponse((r) => new URL(r.url()).pathname === `${API}/${id}`);
    await page.goto(`/admin/kandidat/${id}/edit`);
    await detail;
    await goStep(page, "Profil & Media");
    await expect(galleryImages(page)).toHaveCount(1);
    const list = page.waitForResponse((r) => new URL(r.url()).pathname === API);
    release();
    await list;
    await page.waitForLoadState("networkidle");
    await expect(galleryImages(page)).toHaveCount(1);
  });

  test("the preview page links the gallery photo and the PDF to the uploaded files", async ({ page }) => {
    await openList(page);
    await row(page, NAME).getByRole("button", { name: "Preview" }).click();
    await expect(page.getByRole("heading", { name: `Preview Kandidat – ${NAME}` })).toBeVisible();
    for (const [label, type, expected] of [
      ["poster.png", "PHOTO", current.gallery[0]],
      ["visi-misi.pdf", "PDF", files.pdf],
    ] as const) {
      const link = page.getByRole("link", { name: `Lihat ${type}` });
      await expect(link, label).toHaveAttribute("href", /^blob:/);
      expectSameBytes(await bytesInPage(page, (await link.getAttribute("href"))!), expected, `preview ${type}`);
    }
  });

  test("unpublish (save as draft) hides the candidate from the public; publish shows it again", async ({ page }) => {
    await openList(page);
    await editFromList(page, NAME, id);
    await page.getByRole("button", { name: "Simpan Draft" }).click();
    await expect(page).toHaveURL(/\/admin\/kandidat$/);
    await expect(row(page, NAME).locator(".status-chip")).toHaveText("Draft");
    expect(candidate(NAME).status).toBe("DRAFT");
    expect(await publicNames(page)).not.toContain(NAME);
    expect((await page.request.get(`/api/v1/elections/${ELECTION_ID}/candidates/${id}`)).status()).toBe(404);
    expect((await page.request.get(`/api/v1/elections/${ELECTION_ID}/candidates/${id}/media/profile`)).status()).toBe(404);
    // Saving as a draft keeps the media.
    expect(mediaRows(id).map((m) => m.slot).sort()).toEqual(["pdf_visimisi", "poster", "profile"]);

    await editFromList(page, NAME, id);
    await publish(page);
    await expect(row(page, NAME).locator(".status-chip")).toHaveText("Terpublikasi");
    expect(candidate(NAME).status).toBe("APPROVED");
    expect(await publicNames(page)).toContain(NAME);

    // The unpublish endpoint (no control in the pages calls it) before voting opens.
    const res = await page.request.post(`${API}/${id}/unpublish`, { headers: await asAccount(page.request) });
    expect(res.status()).toBe(200);
    expect(candidate(NAME).status).toBe("PENDING");
    expect(await publicNames(page)).not.toContain(NAME);
    expect((await page.request.post(`${API}/${id}/publish`, { headers: await asAccount(page.request) })).status()).toBe(200);
  });

  test("archive, then delete before voting opens: cancel keeps the candidate, confirm removes it", async ({ page }) => {
    await openList(page);
    await page.getByRole("button", { name: "+ Tambah Kandidat" }).click();
    await page.getByLabel("Nama Kandidat *").fill(DRAFT_NAME);
    await page.getByLabel("Nomor Urut *").fill("8");
    await page.getByRole("button", { name: "Simpan Draft" }).click();
    await expect(row(page, DRAFT_NAME).locator(".status-chip")).toHaveText("Draft");

    // Archiving saves the status and touches no other field (plan step 34).
    const saved = candidate(DRAFT_NAME);
    await row(page, DRAFT_NAME).getByRole("button", { name: "Arsipkan" }).click();
    await inPopup(page, "Arsipkan").click();
    await expect(row(page, DRAFT_NAME).locator(".status-chip")).toHaveText("Arsip");
    expect(candidate(DRAFT_NAME)).toEqual({ ...saved, status: "ARCHIVED" });

    await row(page, DRAFT_NAME).getByRole("button", { name: "Hapus" }).click();
    await inPopup(page, "Batal").click();
    await expect(row(page, DRAFT_NAME)).toBeVisible();
    expect(candidate(DRAFT_NAME).deleted).toBe(false);

    await row(page, DRAFT_NAME).getByRole("button", { name: "Hapus" }).click();
    await inPopup(page, "Hapus").click();
    await expect(row(page, DRAFT_NAME)).toHaveCount(0);
    expect(candidate(DRAFT_NAME).deleted).toBe(true);
    await page.reload();
    await expect(row(page, NAME)).toBeVisible();
    await expect(row(page, DRAFT_NAME)).toHaveCount(0);
  });

  test("after voting opened: delete and unpublish are refused and shown; the candidate is unchanged", async ({ page }) => {
    setVotingWindow("VOTING_OPEN", "now() - interval '1 hour'", "now() + interval '1 day'");
    const before = candidate(NAME);
    const rows = () => sql(`SELECT id, status, number, deleted_at IS NULL FROM candidates WHERE election_id = ${ELECTION_ID} ORDER BY id`);
    const all = rows();
    await openList(page);

    await row(page, NAME).getByRole("button", { name: "Hapus" }).click();
    await inPopup(page, "Hapus").click();
    await expect(popup(page)).toContainText("Gagal Menghapus");
    await expect(popup(page)).toContainText(LOCKED_DELETE);
    await inPopup(page, "Tutup").click();
    await expect(row(page, NAME)).toBeVisible();

    // The pages unpublish by saving as a draft.
    await editFromList(page, NAME, id);
    await page.getByRole("button", { name: "Simpan Draft" }).click();
    await expect(page.locator(".alert")).toHaveText(LOCKED_STATUS);
    await expect(page).toHaveURL((u) => u.pathname === `/admin/kandidat/${id}/edit`);

    const unpublish = await page.request.post(`${API}/${id}/unpublish`, { headers: await asAccount(page.request) });
    expect(unpublish.status()).toBe(409);
    expect(await unpublish.json()).toMatchObject({ code: "CANDIDATE_LOCKED", message: LOCKED_UNPUBLISH });

    expect(candidate(NAME)).toEqual(before);
    expect(rows()).toEqual(all);
    expect(await publicNames(page)).toContain(NAME);

    // Content can still be corrected: publishing again keeps the counted status.
    await page.getByLabel("Tagline (opsional)").fill("Diperbaiki setelah dibuka");
    await publish(page);
    expect(candidate(NAME)).toMatchObject({ status: "APPROVED", tagline: "Diperbaiki setelah dibuka", deleted: false });
  });
});
