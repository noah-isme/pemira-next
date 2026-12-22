/**
 * Activation and reset codes in the browser (plan step 17): an admin issues a code on the voter detail page, the
 * voter sets a password with the link or by typing, and no code ever reaches the server in a URL (asserted from the
 * server's request log). Needs the voter detail endpoint of step 26 for the admin page.
 */
import { expect, test, type Page } from "@playwright/test";
import { loginAdmin, loginVoter, sql } from "../support/helpers";
import { requestLog } from "../support/stack-next";

const VOTER_ID = 5; // on election 1's roll, without an account in the target seed
const NIM = "2000000005";
const NAME = "Mahasiswa Contoh Lima";

test.skip(!!process.env.E2E_BASE_URL, "needs the request log and the database of the local stack");

test.beforeAll(() => {
  // An account as the roll creates it: no password, not activated.
  sql(`INSERT INTO user_accounts (username, full_name, role, voter_id) VALUES ('${NIM}', '${NAME}', 'STUDENT', ${VOTER_ID})`);
});
test.afterAll(() => {
  sql(`DELETE FROM user_accounts WHERE username = '${NIM}'`);
});

async function issue(page: Page): Promise<{ code: string; link: string }> {
  const [[rollId]] = sql(`SELECT id FROM election_voters WHERE election_id = 1 AND voter_id = ${VOTER_ID}`);
  await page.goto(`/admin/dpt/${rollId}`);
  await expect(page.getByText(NAME).first()).toBeVisible();
  await page.getByRole("button", { name: "Terbitkan Kode" }).click();
  const code = await page.getByTestId("account-code").innerText();
  expect(code).toMatch(/^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){2}$/);
  const link = await page.getByTestId("account-code-link").innerText();
  // Shown once: a reload has nothing to show.
  await page.reload();
  await expect(page.getByRole("button", { name: "Terbitkan Kode" })).toBeVisible();
  await expect(page.getByTestId("account-code")).toHaveCount(0);
  return { code, link };
}

async function savePassword(page: Page, password: string) {
  await page.locator('input[name="newPassword"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await page.getByRole("button", { name: "Simpan Password" }).click();
}

test("a voter activates with the link, resets with a typed code, and no code appears in a request URL", async ({ page, browser }) => {
  const earlier = requestLog().length; // other specs issue and use codes too
  await loginAdmin(page);
  const activation = await issue(page);

  const phone = await browser.newContext();
  const voter = await phone.newPage();
  await voter.goto(activation.link);
  await expect(voter.locator('input[name="identifier"]')).toHaveValue(NIM);
  await expect(voter.locator('input[name="code"]')).toHaveValue(activation.code);
  await expect(voter).toHaveURL((u) => u.pathname === "/reset-password" && u.hash === "" && u.search === "");
  await savePassword(voter, "sandi-pertama-1");
  await expect(voter.getByText("Password berhasil disimpan")).toBeVisible();
  await loginVoter(voter, NIM, "sandi-pertama-1");

  const reset = await issue(page);
  const other = await browser.newContext();
  const form = await other.newPage();
  await form.goto("/reset-password");
  await form.locator('input[name="identifier"]').fill(NIM);
  await form.locator('input[name="code"]').fill(reset.code.toLowerCase());
  await savePassword(form, "sandi-kedua-2");
  await expect(form.getByText("Password berhasil disimpan")).toBeVisible();
  // The reset ended the session on the phone.
  expect((await voter.request.get("/api/v1/auth/me")).status()).toBe(401);
  await loginVoter(form, NIM, "sandi-kedua-2");

  // A form sent before the page's script runs does not put its fields in the URL either.
  const noScript = await browser.newContext({ javaScriptEnabled: false });
  const bare = await noScript.newPage();
  await bare.goto(reset.link);
  await bare.locator('input[name="identifier"]').fill(NIM);
  await bare.locator('input[name="code"]').fill(reset.code);
  await savePassword(bare, "sandi-ketiga-3");
  await bare.waitForLoadState();

  const log = requestLog();
  const paths = log.slice(earlier).map((r) => `${r.method} ${r.url.split("?")[0]}`);
  // The log is the real one: it has the page, the three form posts and the admin's requests.
  expect(paths).toContain("GET /reset-password");
  expect(paths).toContain("POST /reset-password");
  expect(paths.filter((p) => p === "POST /api/v1/auth/set-password")).toHaveLength(2);
  expect(paths.filter((p) => p === `POST /api/v1/admin/voters/${VOTER_ID}/reset-code`)).toHaveLength(2);
  const sent = log.map((r) => `${r.url} ${r.referer ?? ""}`).join("\n").toUpperCase();
  for (const { code } of [activation, reset]) {
    expect(sent).not.toContain(code);
    expect(sent).not.toContain(code.replaceAll("-", ""));
  }
  await Promise.all([phone, other, noScript].map((c) => c.close()));
});
