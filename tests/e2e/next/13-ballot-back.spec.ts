/**
 * A shared device: the voter signs out from a ballot that got no answer, and the next person presses Back. Browsers can
 * bring the page back from memory as it was (back/forward cache), with the choice on it. Playwright turns that cache off,
 * so these tests start their own browser with it on, and first prove that it works there.
 */
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { ELECTION_ID, asAccount, TPS_ID, accounts, apiLogin, loginVoter, sql } from "../support/helpers";

test.skip(!!process.env.E2E_BASE_URL && !process.env.E2E_KEEP_STACK, "needs the database of the local stack");

let browser: Browser;
test.beforeAll(async () => {
  // The full browser: the headless shell has no such cache.
  browser = await chromium.launch({ channel: "chromium", ignoreDefaultArgs: ["--disable-back-forward-cache"] });
});
test.afterAll(async () => {
  await browser?.close();
  sql(`DELETE FROM tps_checkins WHERE election_id = ${ELECTION_ID}`);
});

const open = async (baseURL: string): Promise<Page> => (await browser.newContext({ baseURL, locale: "id-ID", timezoneId: "Asia/Jakarta" })).newPage();

/** Has the page note, for `restored`, that it came back from memory and whether anything on it could be seen then. */
const watch = (page: Page) =>
  page.evaluate(() => {
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) localStorage.setItem("test.restored", getComputedStyle(document.body).visibility);
    });
  });
const restored = (page: Page) => page.evaluate(() => localStorage.getItem("test.restored"));
/** Not `page.goBack()`: it waits for a load, and a restored page has none. */
const back = async (page: Page, url: RegExp) => {
  await page.evaluate(() => window.history.back()).catch(() => {});
  await expect(page).toHaveURL(url);
};

test("this browser does restore pages from memory", async ({ baseURL }) => {
  const page = await open(baseURL!);
  await page.goto("/tentang");
  await watch(page);
  await page.goto("/panduan");
  await back(page, /\/tentang$/);
  await expect.poll(() => restored(page)).toBe("visible");
  await page.context().close();
});

/** The page does come back from memory, but out of sight, and is replaced by the sign-in page. */
async function backShowsNoChoice(page: Page) {
  await back(page, /\/login$/);
  await expect.poll(() => restored(page)).toBe("hidden");
  await expect(page.getByRole("button", { name: "Masuk untuk Memilih" })).toBeVisible();
  await expect(page.getByText(/Calon Satu/)).toHaveCount(0);
}

test("the online ballot: Back after signing out shows no choice", async ({ baseURL }) => {
  const page = await open(baseURL!);
  await loginVoter(page, accounts.voterOnline);
  await page.goto("/voting");
  await page.route("**/api/v1/voting/online/cast", (route) => route.abort("connectionreset"));
  await page.locator(".kandidat-voting-card").first().click();
  await page.getByLabel("Saya menyatakan pilihan ini benar dan sadar.").check();
  await page.getByRole("button", { name: "LANJUT KE TTD" }).click();
  await expect(page.getByRole("button", { name: "KIRIM ULANG" })).toBeVisible();
  await expect(page.getByText(/Calon Satu/).first()).toBeVisible();
  await watch(page);
  // This page has no sign-out of its own; what the button elsewhere does: end the session, then load the sign-in page.
  expect(await page.evaluate(() => fetch("/api/v1/auth/logout", { method: "POST" }).then((r) => r.status))).toBe(200);
  await page.evaluate((to) => window.location.assign(to), "/login");
  await expect(page).toHaveURL(/\/login$/);
  await backShowsNoChoice(page);
  await page.context().close();
});

test("the station ballot: Back after \"Keluar\" shows no choice", async ({ baseURL, playwright }) => {
  const operator = await playwright.request.newContext({ baseURL });
  await apiLogin(operator, accounts.admin);
  const { qr_payload } = await (await operator.get(`/api/v1/admin/tps/${TPS_ID}/qr/print`)).json();
  const page = await open(baseURL!);
  await loginVoter(page, accounts.voterTps);
  const scan = await page.request.post("/api/v1/tps/checkin/scan", { headers: await asAccount(page.request), data: { qr_payload } });
  expect(scan.ok(), await scan.text()).toBe(true);
  const { id } = (await scan.json()).data.checkin;
  expect((await operator.post(`/api/v1/admin/elections/${ELECTION_ID}/tps/${TPS_ID}/checkins/${id}/approve`, { headers: await asAccount(operator) })).ok()).toBe(true);
  await operator.dispose();

  await page.goto("/voting-tps/vote");
  await page.route("**/api/v1/voting/tps/cast", (route) => route.abort("connectionreset"));
  await page.getByRole("radio", { name: /Calon Satu/ }).check();
  await page.getByRole("button", { name: "Lanjut ke Konfirmasi" }).click();
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Kirim Suara" }).click();
  await expect(page.getByText("Memeriksa status suara Anda...")).toBeVisible();
  await expect(page.getByText(/Calon Satu/).first()).toBeVisible();
  await watch(page);
  await page.locator(".user-menu-trigger").click();
  await page.locator(".user-dropdown").getByRole("button", { name: /Keluar|Logout/ }).click();
  await expect(page).toHaveURL(/\/login$/);
  await backShowsNoChoice(page);
  await page.context().close();
});
