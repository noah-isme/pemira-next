/**
 * Station visits with two devices (plan steps 32 and 33, docs/tps-flow.md): the voter's phone and the operator's
 * panel are two browser contexts, each with a stubbed camera. A vote is asserted on the voter side (`has_voted`) and
 * as a turnout increase of one, never as a link between the voter and a ballot: the database has none.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { qrSvg, showToCamera, stubCamera } from "../support/camera";
import { ELECTION_ID, asAccount, TPS_ID, accounts, apiLogin, loginAdmin, loginVoter, sql } from "../support/helpers";

test.skip(!!process.env.E2E_BASE_URL, "needs the database of the local stack");

const STATION = "TPS Contoh 1";
const voter = {
  online: { id: 1, nim: accounts.voterOnline, name: "Mahasiswa Contoh Satu" },
  tps: { id: 2, nim: accounts.voterTps, name: "Mahasiswa Contoh Dua" },
  lecturer: { id: 3, nim: accounts.lecturer, name: "Dosen Contoh" },
  extra: { id: 4, nim: accounts.voterExtra, name: "Mahasiswa Contoh Empat" },
  noAccount: { id: 5, nim: "2000000005", name: "Mahasiswa Contoh Lima" },
};
/** A candidate whose id and name appear nowhere by chance, to look for in the operator's traffic. */
const MARKED = { id: 918273645, name: "Calon Penanda Xylofon" };
const CANDIDATES = [/Calon Satu/, /Wakil Satu/, /Calon Dua/, /Wakil Dua/, /Calon Tiga/, new RegExp(MARKED.name), new RegExp(String(MARKED.id))];

const count = (query: string) => Number(sql(`SELECT count(*) FROM ${query}`)[0][0]);
const turnout = () => count(`votes WHERE election_id = ${ELECTION_ID}`);
const hasVoted = (voterId: number) => sql(`SELECT has_voted FROM voter_status WHERE election_id = ${ELECTION_ID} AND voter_id = ${voterId}`)[0][0] === "t";
const checkins = (voterId: number) => sql(`SELECT status FROM tps_checkins WHERE voter_id = ${voterId} ORDER BY id`).map((r) => r[0]);

/** Election 1 back to the seed: nobody voted, nothing sealed. The guards of a sealed election are bypassed. */
function restore() {
  sql(`BEGIN; SET LOCAL session_replication_role = replica;
    DELETE FROM votes WHERE election_id = ${ELECTION_ID};
    DELETE FROM published_groups WHERE election_id = ${ELECTION_ID};
    DELETE FROM tps_checkins WHERE election_id = ${ELECTION_ID};
    DELETE FROM voter_tps_qr WHERE election_id = ${ELECTION_ID};
    DELETE FROM candidates WHERE id = ${MARKED.id};
    UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL, cast_idempotency_key_hash = NULL WHERE election_id = ${ELECTION_ID};
    UPDATE election_voters SET voted_at = NULL WHERE election_id = ${ELECTION_ID};
    UPDATE elections e SET (status, current_phase, admin_closed_at, sealed_at, updated_at) = (SELECT status, current_phase, admin_closed_at, sealed_at, updated_at FROM e2e_election_before b WHERE b.id = e.id) WHERE id = ${ELECTION_ID};
    DROP TABLE e2e_election_before;
    COMMIT`);
}

let stationQr = "";

test.beforeAll(async ({ playwright, baseURL }) => {
  expect(turnout()).toBe(0);
  expect(count(`tps_checkins WHERE election_id = ${ELECTION_ID}`)).toBe(0);
  sql(`CREATE TABLE e2e_election_before AS SELECT * FROM elections WHERE id = ${ELECTION_ID}`);
  sql(`INSERT INTO candidates (id, election_id, number, name, status) VALUES (${MARKED.id}, ${ELECTION_ID}, 9, '${MARKED.name}', 'PUBLISHED')`);
  // What the admin prints and hangs up at the station.
  const admin = await playwright.request.newContext({ baseURL });
  await apiLogin(admin, accounts.admin);
  stationQr = ((await (await admin.get(`/api/v1/admin/tps/${TPS_ID}/qr/print`)).json()) as { qr_payload: string }).qr_payload;
  expect(stationQr).toMatch(/^PEMIRA\|S1\|/);
  await admin.dispose();
});
test.afterAll(restore);

const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

async function device(browser: Browser, camera: string | null = null): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await stubCamera(page, camera);
  return page;
}

async function phoneOf(browser: Browser, who: { nim: string }): Promise<Page> {
  const phone = await device(browser, stationQr);
  await loginVoter(phone, who.nim);
  return phone;
}

async function panel(browser: Browser): Promise<Page> {
  const page = await device(browser);
  await loginAdmin(page, accounts.operator);
  await expect(page).toHaveURL(new RegExp(`/tps-panel\\?tpsId=${TPS_ID}$`)); // the operator's only station
  await expect(page.getByTestId("queue").getByText(/Tidak ada pemilih yang menunggu|Setujui|Batalkan/).first()).toBeVisible();
  return page;
}

const startCamera = (page: Page) => page.getByRole("button", { name: "Mulai kamera" }).click();
const onPath = (path: string) => (u: URL) => u.pathname === path;
const queueRow = (page: Page, name: string) => page.getByTestId("queue").getByRole("row").filter({ hasText: name });

async function scanStation(phone: Page) {
  await phone.goto("/voting-tps");
  await phone.getByRole("button", { name: "Pindai QR TPS" }).click();
  await expect(phone).toHaveURL(onPath("/voting-tps/scanner"));
  await startCamera(phone);
  await expect(phone).toHaveURL(onPath("/voting-tps/validate"));
  await expect(phone.getByRole("heading", { name: "Menunggu persetujuan petugas" })).toBeVisible();
  await expect(phone.getByText(`${STATION} (TPS-01)`)).toBeVisible();
}

async function fillBallot(phone: Page) {
  await expect(phone).toHaveURL(onPath("/voting-tps/vote"));
  await expect(phone.getByRole("radio")).toHaveCount(3);
  await phone.getByRole("radio", { name: /Calon Satu - Wakil Satu/ }).check();
  await phone.getByRole("button", { name: "Lanjut ke Konfirmasi" }).click();
  await phone.getByRole("checkbox").check();
}

async function castBallot(phone: Page) {
  await fillBallot(phone);
  await phone.getByRole("button", { name: "Kirim Suara" }).click();
  await expect(phone.getByRole("heading", { name: "Suara Anda telah tercatat" })).toBeVisible();
  await expect(phone).toHaveURL(onPath("/voting-tps/success"));
}

/** Opens the scanner from the dashboard of the panel and shows it the QR that is on the voter's screen. */
async function operatorScans(operator: Page, phone: Page) {
  await operator.getByRole("button", { name: "Pindai QR pemilih" }).click();
  await expect(operator).toHaveURL((u) => u.pathname === "/tps-panel/scan-qr" && u.searchParams.get("tpsId") === String(TPS_ID));
  const shown = await phone.getByTestId("voter-qr").evaluate((svg) => {
    const copy = svg.cloneNode(true) as SVGElement;
    copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    return copy.outerHTML;
  });
  await startCamera(operator);
  await showToCamera(operator, shown);
}

/** Everything a page received and keeps, for the rule that no candidate reaches an operator's device. */
function recordTraffic(page: Page) {
  const bodies: Promise<{ url: string; text: string }>[] = [];
  page.context().on("response", (r) => {
    bodies.push(r.text().then((text) => ({ url: r.url(), text }), () => ({ url: r.url(), text: "" })));
  });
  return async () => {
    const stored = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
    return [...(await Promise.all(bodies)), { url: "storage", text: stored }];
  };
}

test.describe("station visits", () => {
  test("tps.rule.panel.no-candidate-in-traffic: the voter scans the station QR, the operator approves, the vote counts once", async ({ browser }) => {
    const before = turnout();
    const operator = await device(browser);
    const traffic = recordTraffic(operator);
    await loginAdmin(operator, accounts.operator);
    await expect(operator).toHaveURL(new RegExp(`/tps-panel\\?tpsId=${TPS_ID}$`));

    const phone = await phoneOf(browser, voter.tps);
    await scanStation(phone);
    expect(checkins(voter.tps.id)).toEqual(["PENDING"]);
    // Reloading, and any other screen of the flow, comes back to the step the server knows.
    await phone.reload();
    await expect(phone.getByRole("heading", { name: "Menunggu persetujuan petugas" })).toBeVisible();
    for (const path of ["/voting-tps", "/voting-tps/scanner", "/voting-tps/vote", "/voting-tps/success"]) {
      await phone.goto(path);
      await expect(phone, path).toHaveURL(onPath("/voting-tps/validate"));
    }

    await operator.getByRole("button", { name: `Setujui ${voter.tps.name}` }).click();
    await expect(queueRow(operator, voter.tps.name)).toContainText("Boleh memilih");
    await expect(phone).toHaveURL(onPath("/voting-tps/vote")); // by itself
    await expect(phone.getByTestId("ballot-countdown")).toHaveText(/^1[45]:\d\d$/);
    await phone.reload();
    await expect(phone.getByRole("radio").first()).toBeVisible();
    await castBallot(phone);
    await expect(phone.locator("body")).toContainText(STATION);
    await expect(phone.locator("body")).not.toContainText(/Calon/);

    expect(hasVoted(voter.tps.id)).toBe(true);
    expect(turnout()).toBe(before + 1);
    expect(checkins(voter.tps.id)).toEqual(["USED"]);
    await phone.goto("/voting-tps/vote");
    await expect(phone).toHaveURL(onPath("/voting-tps/success"));
    expect(await phone.evaluate(() => Object.keys(sessionStorage))).toEqual([]);

    // The panel sees the visit completed; the other screens of the panel belong to the visit too.
    await expect(operator.getByTestId("visits")).toContainText(voter.tps.name);
    await expect(operator.getByTestId("count-used")).toContainText("1");
    await expect(queueRow(operator, voter.tps.name)).toHaveCount(0);
    await operator.getByTestId("visits").getByRole("button", { name: voter.tps.name }).click();
    await expect(operator.getByRole("heading", { name: voter.tps.name })).toBeVisible();
    await operator.getByRole("button", { name: /Kembali ke dashboard TPS/ }).click();
    await operator.getByRole("button", { name: "Riwayat" }).click();
    await expect(operator.getByRole("row").filter({ hasText: voter.tps.name })).toContainText("Sudah memilih");
    await operator.getByRole("button", { name: /Kembali ke dashboard TPS/ }).click();
    await operator.getByRole("button", { name: "Informasi TPS" }).click();
    await expect(operator.getByText("Operator TPS Satu").first()).toBeVisible();
    await operator.goto(`/tps-panel/scan-qr?tpsId=${TPS_ID}`);
    await expect(operator.getByRole("button", { name: "Mulai kamera" })).toBeVisible();

    const seen = await traffic();
    expect(seen.filter((r) => r.url.includes("/api/v1/")).length).toBeGreaterThan(8);
    for (const { url, text } of seen) for (const pattern of CANDIDATES) expect(pattern.test(text), `${pattern} in ${url}`).toBe(false);

    await phone.goto("/voting-tps/success");
    await phone.getByRole("button", { name: "Keluar" }).click();
    await expect(phone).toHaveURL(onPath("/login"));
    expect((await phone.request.get("/api/v1/auth/me")).status()).toBe(401);
  });

  test("the operator scans the QR on the voter's dashboard: approved at once, the phone opens the ballot by itself", async ({ browser }) => {
    const before = turnout();
    const phone = await phoneOf(browser, voter.extra);
    await phone.goto("/dashboard?qr=1");
    await expect(phone.getByTestId("voter-qr").first()).toBeVisible();

    const operator = await panel(browser);
    await operatorScans(operator, phone);
    await expect(operator).toHaveURL((u) => u.pathname === "/tps-panel/checkin-success" && u.searchParams.get("tpsId") === String(TPS_ID));
    await expect(operator.getByRole("heading", { name: "Pemilih berhasil check-in" })).toBeVisible();
    await expect(operator.getByText(voter.extra.nim)).toBeVisible();
    await expect(operator).toHaveURL(new RegExp(`/tps-panel\\?tpsId=${TPS_ID}$`)); // back by itself

    await castBallot(phone);
    expect(hasVoted(voter.extra.id)).toBe(true);
    expect(turnout()).toBe(before + 1);
    await expect(operator.getByTestId("visits")).toContainText(voter.extra.name);
  });

  test("a rejection shows its reason and the way on; a second check-in, by NIM, is cancelled by the operator", async ({ browser }) => {
    const before = turnout();
    const phone = await phoneOf(browser, voter.lecturer);
    await scanStation(phone);
    const operator = await panel(browser);
    await operator.getByRole("button", { name: `Tolak ${voter.lecturer.name}` }).click();
    await operator.getByPlaceholder("Alasan penolakan").fill("Kartu identitas tidak sesuai");
    await operator.getByRole("button", { name: "Tolak check-in" }).click();

    const alert = phone.locator(".validation-card[role=alert]");
    await expect(alert).toContainText("Check-in ditolak petugas");
    await expect(alert).toContainText("Kartu identitas tidak sesuai");
    await phone.reload();
    await expect(alert).toContainText("Kartu identitas tidak sesuai");
    await alert.getByRole("button", { name: "Check-in lagi" }).click();
    await expect(phone).toHaveURL(onPath("/voting-tps/scanner"));
    await startCamera(phone);
    await expect(phone).toHaveURL(onPath("/voting-tps/validate"));
    expect(checkins(voter.lecturer.id)).toEqual(["REJECTED", "PENDING"]);

    await operator.getByRole("button", { name: "Input NIM" }).click();
    await operator.getByLabel("NIM pemilih (tanpa QR)").fill(voter.lecturer.nim);
    await operator.getByRole("button", { name: "Check-in", exact: true }).click();
    await expect(operator).toHaveURL(onPath("/tps-panel/checkin-success"));
    await expect(phone).toHaveURL(onPath("/voting-tps/vote"));
    await operator.getByRole("button", { name: /Kembali ke dashboard TPS/ }).click();
    await operator.getByRole("button", { name: `Batalkan ${voter.lecturer.name}` }).click();
    await operator.getByRole("button", { name: "Batalkan check-in", exact: true }).click();
    await expect(queueRow(operator, voter.lecturer.name)).toHaveCount(0);
    await fillBallot(phone);
    await phone.getByRole("button", { name: "Kirim Suara" }).click();
    await expect(alert).toContainText("Check-in dibatalkan petugas.");
    expect(checkins(voter.lecturer.id)).toEqual(["REJECTED", "CANCELLED"]);
    expect(turnout()).toBe(before);
  });

  test("tps.rule.day-code-visit-e2e: a voter without a password gets a code, sets one, signs in and votes", async ({ browser }) => {
    const { id, nim, name } = voter.noAccount;
    sql(`INSERT INTO user_accounts (username, full_name, role, voter_id) VALUES ('${nim}', '${name}', 'STUDENT', ${id})`);
    try {
      const before = turnout();
      const admin = await device(browser);
      await loginAdmin(admin);
      const [[rollId]] = sql(`SELECT id FROM election_voters WHERE election_id = ${ELECTION_ID} AND voter_id = ${id}`);
      await admin.goto(`/admin/dpt/${rollId}`);
      await admin.getByRole("button", { name: "Terbitkan Kode" }).click();
      const code = await admin.getByTestId("account-code").innerText();

      const phone = await device(browser);
      await phone.goto("/reset-password");
      await phone.locator('input[name="identifier"]').fill(nim);
      await phone.locator('input[name="code"]').fill(code);
      await phone.locator('input[name="newPassword"]').fill("sandi-hari-h-1");
      await phone.locator('input[name="confirmPassword"]').fill("sandi-hari-h-1");
      await phone.getByRole("button", { name: "Simpan Password" }).click();
      await expect(phone.getByText("Password berhasil disimpan")).toBeVisible();
      await loginVoter(phone, nim, "sandi-hari-h-1");
      await phone.goto("/voting-tps");
      await phone.getByRole("button", { name: "Tunjukkan QR saya ke petugas" }).click();
      await expect(phone.getByTestId("voter-qr").first()).toBeVisible();

      const operator = await panel(browser);
      await operatorScans(operator, phone);
      await expect(operator.getByRole("heading", { name: "Pemilih berhasil check-in" })).toBeVisible();
      await castBallot(phone);
      expect(hasVoted(id)).toBe(true);
      expect(turnout()).toBe(before + 1);
    } finally {
      sql(`DELETE FROM user_accounts WHERE username = '${nim}'`);
    }
  });

  test("tps.rule.phone.lost-cast-response-same-key: the answer to a recorded vote is lost; it is sent again and counts once", async ({ browser }) => {
    const before = turnout();
    const phone = await phoneOf(browser, voter.online);
    await scanStation(phone);
    const operator = await panel(browser);
    await operator.getByRole("button", { name: `Setujui ${voter.online.name}` }).click();
    await fillBallot(phone);

    const keys: string[] = [];
    await phone.route("**/api/v1/voting/tps/cast", async (route) => {
      keys.push(route.request().headers()["idempotency-key"]);
      if (keys.length > 1) return route.continue();
      expect((await route.fetch()).status()).toBe(200); // committed
      return route.abort("connectionreset");
    });
    await phone.getByRole("button", { name: "Kirim Suara" }).click();
    await expect(phone.getByText("Memeriksa status suara Anda...")).toBeVisible();
    expect(turnout()).toBe(before + 1);
    await expect(phone.getByRole("heading", { name: "Suara Anda telah tercatat" })).toBeVisible();
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(turnout()).toBe(before + 1);
  });

  test("scans that check nobody in: a foreign code, the wrong kind on either device, a voter who has voted", async ({ browser }) => {
    const rows = count("tps_checkins");
    const operator = await panel(browser);
    await operator.getByRole("button", { name: "Pindai QR pemilih" }).click();
    await startCamera(operator);
    const error = operator.locator(".checkin-desk > [role=alert]");
    await showToCamera(operator, qrSvg("this-is-not-a-voter-qr"));
    await expect(error).toHaveText("QR tidak dikenali. Minta pemilih membuka QR di dasbornya.");
    await operator.waitForTimeout(1600); // two scans are at least 1.5 s apart
    await showToCamera(operator, qrSvg(stationQr));
    await expect(error).toContainText("Ini QR TPS, bukan QR pemilih");
    await operator.getByLabel("NIM pemilih (tanpa QR)").fill(voter.tps.nim);
    await operator.getByRole("button", { name: "Check-in", exact: true }).click();
    await expect(error).toHaveText("Pemilih sudah memberikan suara.");
    await expect(operator).toHaveURL(onPath("/tps-panel/scan-qr"));

    const phone = await device(browser, "this-is-not-a-station-qr");
    await loginVoter(phone, voter.lecturer.nim);
    await phone.goto("/voting-tps/scanner");
    await startCamera(phone);
    await expect(phone.locator(".scanner-message[role=alert]")).toContainText("Ini bukan QR TPS");
    await expect(phone).toHaveURL(onPath("/voting-tps/scanner"));
    expect(count("tps_checkins")).toBe(rows);
  });

  // Last: it closes and seals the election.
  test("voting closes while the voter is approved: no vote, and the phone says so", async ({ browser, playwright, baseURL }) => {
    const before = turnout();
    const phone = await phoneOf(browser, voter.lecturer);
    await scanStation(phone);
    const operator = await panel(browser);
    await operator.getByRole("button", { name: `Setujui ${voter.lecturer.name}` }).click();
    await fillBallot(phone);

    const admin = await playwright.request.newContext({ baseURL });
    await apiLogin(admin, accounts.admin);
    const closed = await admin.post(`/api/v1/admin/elections/${ELECTION_ID}/actions/close-voting`, { headers: await asAccount(admin) });
    expect(closed.ok(), await closed.text()).toBe(true);
    await admin.dispose();

    await phone.getByRole("button", { name: "Kirim Suara" }).click();
    const alert = phone.locator(".validation-card[role=alert]");
    await expect(alert).toContainText("Pemungutan suara telah ditutup. Suara Anda tidak tercatat.");
    await phone.reload();
    await expect(alert).toContainText("Pemungutan suara telah ditutup. Suara Anda tidak tercatat.");
    await expect(alert.getByRole("button")).toHaveText(["Kembali ke Dashboard"]);
    await expect(queueRow(operator, voter.lecturer.name)).toHaveCount(0);
    expect(hasVoted(voter.lecturer.id)).toBe(false);
    expect(turnout()).toBe(before);
  });
});
