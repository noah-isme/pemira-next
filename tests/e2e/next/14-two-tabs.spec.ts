/**
 * Two tabs of one browser share their cookies. Tab A shows voter 1's ballot; voter 2 signs in in tab B, and tab A does
 * not learn of it because its checks of the session fail. What is sent from tab A is recorded for nobody.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { ELECTION_ID, PASSWORD, TPS_ID, accounts, loginVoter, sql } from "../support/helpers";

test.skip(!!process.env.E2E_BASE_URL, "needs the database of the local stack");

const SECOND = accounts.lecturer; // voter id 3
const clean = () => sql(`DELETE FROM tps_checkins WHERE election_id = ${ELECTION_ID}`);
test.beforeEach(clean);
test.afterAll(clean);

/** Votes and voters who voted: `sql` splits the columns. */
const recorded = () =>
  sql(`SELECT (SELECT count(*) FROM votes WHERE election_id = ${ELECTION_ID}), (SELECT count(*) FROM voter_status WHERE election_id = ${ELECTION_ID} AND has_voted)`)[0].join("|");
const approve = (voterId: number) =>
  sql(`INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, expires_at, approved_at)
       VALUES (${ELECTION_ID}, ${TPS_ID}, ${voterId}, 'APPROVED', 'OPERATOR_SCAN', now() + interval '15 minutes', now())`);

const ME = "**/api/v1/auth/me";
/** Voter 2 signs in over the first one, in a tab of the same browser. */
async function signInOver(context: BrowserContext) {
  const tab = await context.newPage();
  await tab.goto("/login");
  await tab.locator('input[name="username"]').fill(SECOND);
  await tab.locator('input[name="password"]').fill(PASSWORD);
  const answer = tab.waitForResponse("**/api/v1/auth/login");
  await tab.getByRole("button", { name: "Masuk untuk Memilih" }).click();
  expect((await answer).status()).toBe(200);
}

async function chooseOnline(page: Page) {
  await page.goto("/voting");
  await page.locator(".kandidat-voting-card").first().click();
  await page.getByLabel("Saya menyatakan pilihan ini benar dan sadar.").check();
}
async function chooseAtStation(page: Page) {
  await page.goto("/voting-tps/vote");
  await page.getByRole("radio", { name: /Calon Satu/ }).check();
  await page.getByRole("button", { name: "Lanjut ke Konfirmasi" }).click();
  await page.getByRole("checkbox").check();
}

/** Only the last request was refused; about a vote sent before, nothing is denied. */
async function expectNotice(page: Page) {
  await expect(page.getByRole("heading", { name: "Akun di browser ini sudah berganti" })).toBeVisible({ timeout: 40_000 });
  await expect(page.getByText(/Permintaan terakhir dari halaman ini ditolak/)).toBeVisible();
  await expect(page.getByText(/Jika Anda sudah mengirim suara sebelum ini, suara itu mungkin sudah tercatat/)).toBeVisible();
  await expect(page.getByText(/tidak tercatat|tidak diproses/)).toHaveCount(0);
  await expect(page.getByText(/Calon Satu/)).toHaveCount(0);
}

for (const way of [
  { name: "online", account: accounts.voterOnline, choose: chooseOnline, send: "LANJUT KE TTD", cast: "**/api/v1/voting/online/cast" },
  { name: "at a station", account: accounts.voterTps, choose: chooseAtStation, send: "Kirim Suara", cast: "**/api/v1/voting/tps/cast" },
]) {
  test(`${way.name}: voter 1's ballot is not recorded for voter 2, and tab A says so`, async ({ page, context }) => {
    // Both could vote at the station right now: only the account stands in the way.
    if (way.name !== "online") [2, 3].forEach(approve);
    const before = recorded();
    await loginVoter(page, way.account);
    await way.choose(page);
    await context.route(ME, (route) => route.abort("connectionreset"));
    await signInOver(context);
    await expect(page.getByText(/Calon Satu/).first()).toBeVisible(); // tab A still shows the ballot of voter 1

    const answer = page.waitForResponse(way.cast);
    await page.getByRole("button", { name: way.send }).click();
    const refusal = await answer;
    expect([refusal.status(), (await refusal.json()).code]).toEqual([409, "ACCOUNT_MISMATCH"]);

    await expectNotice(page);
    expect(recorded()).toBe(before);
    if (way.name !== "online") expect(sql(`SELECT count(*) FROM tps_checkins WHERE status = 'APPROVED' AND election_id = ${ELECTION_ID}`)[0][0]).toBe("2");
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.includes("-cast-")))).toEqual([]);

    // Loaded anew it is voter 2's page, with nothing chosen on it.
    await context.unroute(ME);
    await page.getByRole("button", { name: "Muat ulang" }).click();
    await expect(page.getByRole("heading", { name: "Akun di browser ini sudah berganti" })).toHaveCount(0);
    await expect(page.getByText(/Calon Satu/).first()).toBeVisible();
    await expect(page.getByRole("button", { name: way.send })).toHaveCount(0);
    expect(recorded()).toBe(before);
  });
}

test("at a station: voter 1's vote is recorded but its answer is lost; the refused repeat does not say it was not", async ({ page, context }) => {
  try {
    [2, 3].forEach(approve);
    await loginVoter(page, accounts.voterTps);
    await chooseAtStation(page);
    await context.route(ME, (route) => route.abort("connectionreset"));
    let casts = 0;
    let signedInOver = false;
    await page.route("**/api/v1/voting/tps/cast", async (route) => {
      if (signedInOver) return route.continue();
      if (casts++ === 0) expect((await route.fetch()).status()).toBe(200); // recorded
      await route.abort("connectionreset");
    });
    await page.getByRole("button", { name: "Kirim Suara" }).click();
    await expect(page.getByText("Memeriksa status suara Anda...")).toBeVisible();
    await expect.poll(recorded).toBe("1|1");
    await signInOver(context);
    signedInOver = true;

    await expectNotice(page); // the page repeats the vote by itself
    expect(recorded()).toBe("1|1");
    expect(sql(`SELECT voter_id FROM voter_status WHERE election_id = ${ELECTION_ID} AND has_voted`)).toEqual([["2"]]);
  } finally {
    clean();
    sql(`DELETE FROM votes WHERE election_id = ${ELECTION_ID};
         UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL, cast_idempotency_key_hash = NULL WHERE election_id = ${ELECTION_ID};
         UPDATE election_voters SET voted_at = NULL WHERE election_id = ${ELECTION_ID}`);
  }
});

test("while the session can be checked, tab A is loaded anew by itself and the choice is gone", async ({ page, context }) => {
  await loginVoter(page, accounts.voterOnline);
  await chooseOnline(page);
  await expect(page.getByRole("button", { name: "LANJUT KE TTD" })).toBeVisible();
  const tab = await context.newPage();
  await tab.route(ME, (route) => route.abort("connectionreset")); // else the sign-in page leaves for the dashboard
  await tab.goto("/login");
  await tab.locator('input[name="username"]').fill(SECOND);
  await tab.locator('input[name="password"]').fill(PASSWORD);
  await tab.getByRole("button", { name: "Masuk untuk Memilih" }).click();
  await expect(page.getByRole("button", { name: "LANJUT KE TTD" })).toHaveCount(0);
  await expect(page.locator(".kandidat-voting-card").first()).toBeVisible();
});
