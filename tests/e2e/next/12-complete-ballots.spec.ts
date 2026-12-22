/** More candidates than one page of the public endpoint (10): the public list and both ballots show every one of them. */
import { expect, test } from "@playwright/test";
import { ELECTION_ID, asAccount, TPS_ID, accounts, apiLogin, loginVoter, sql } from "../support/helpers";

test.skip(!!process.env.E2E_BASE_URL, "needs the database of the local stack");

// With the seed's two published candidates (its third is a draft) that makes twelve.
const ADDED = Array.from({ length: 10 }, (_, i) => ({ id: 7101 + i, number: 11 + i, name: `Calon Tambahan ${11 + i}` }));
const LAST = ADDED[9].name;
const clean = () =>
  sql(`DELETE FROM tps_checkins WHERE election_id = ${ELECTION_ID}; DELETE FROM candidates WHERE id BETWEEN ${ADDED[0].id} AND ${ADDED[9].id}`);

test.beforeAll(() => {
  sql(`INSERT INTO candidates (id, election_id, number, name, status) VALUES ${ADDED.map((c) => `(${c.id}, ${ELECTION_ID}, ${c.number}, '${c.name}', 'PUBLISHED')`).join(", ")}`);
});
test.afterAll(clean);

test("the public list", async ({ page }) => {
  await page.goto("/kandidat");
  await expect(page.locator(".kandidat-card")).toHaveCount(12);
  await expect(page.getByText(LAST)).toBeVisible();
});

test("the online ballot", async ({ page }) => {
  await loginVoter(page, accounts.voterOnline);
  await page.goto("/voting");
  await expect(page.locator(".kandidat-voting-card")).toHaveCount(12);
  await page.locator(".kandidat-voting-card").filter({ hasText: LAST }).click();
  await expect(page.getByRole("heading", { name: "Konfirmasi Pilihan" })).toBeVisible();
  await expect(page.getByText(LAST).first()).toBeVisible();
});

test("the station ballot", async ({ page, playwright, baseURL }) => {
  const operator = await playwright.request.newContext({ baseURL });
  await apiLogin(operator, accounts.admin);
  const { qr_payload } = await (await operator.get(`/api/v1/admin/tps/${TPS_ID}/qr/print`)).json();
  await loginVoter(page, accounts.voterTps);
  const scan = await page.request.post("/api/v1/tps/checkin/scan", { headers: await asAccount(page.request), data: { qr_payload } });
  expect(scan.ok(), await scan.text()).toBe(true);
  const { id } = (await scan.json()).data.checkin;
  const approval = await operator.post(`/api/v1/admin/elections/${ELECTION_ID}/tps/${TPS_ID}/checkins/${id}/approve`, { headers: await asAccount(operator) });
  expect(approval.ok(), await approval.text()).toBe(true);
  await operator.dispose();

  await page.goto("/voting-tps/vote");
  await expect(page.getByRole("radio")).toHaveCount(12);
  await page.getByRole("radio", { name: new RegExp(LAST) }).check();
  await expect(page.getByRole("button", { name: "Lanjut ke Konfirmasi" })).toBeEnabled();
});
