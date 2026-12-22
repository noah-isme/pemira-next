/**
 * Activation codes in bulk in the browser (plan step 29): an admin issues a batch on the voter list, sees the cards,
 * downloads the CSV and revokes the batch; a voter activates with a card's link. No code is in any request URL.
 */
import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { loginAdmin, loginVoter, sql } from "../support/helpers";
import { requestLog } from "../support/stack-next";

const VOTERS = [{ id: 5, nim: "2000000005" }, { id: 7, nim: "2000000007" }]; // on election 1's roll, without an account in the seed

test.skip(!!process.env.E2E_BASE_URL, "needs the request log and the database of the local stack");

test.beforeAll(() => {
  for (const v of VOTERS) sql(`INSERT INTO user_accounts (username, full_name, role, voter_id) VALUES ('${v.nim}', 'Pemilih Contoh', 'STUDENT', ${v.id})`);
});
test.afterAll(() => {
  sql(`DELETE FROM user_accounts WHERE username IN ('${VOTERS.map((v) => v.nim).join("', '")}')`);
});

test("issue, print, download, activate, revoke", async ({ page, browser }) => {
  await loginAdmin(page);
  await page.goto("/admin/dpt");
  await page.getByRole("button", { name: "Terbitkan Kode" }).click();
  // The confirmation names the number of voters who would get a code (`count_only`); it issues nothing.
  const question = page.getByText("2 pemilih di seluruh DPT pemilu ini belum aktif dan belum memegang kode.");
  await expect(question).toBeVisible();
  await page.getByRole("button", { name: "Batal", exact: true }).click();
  await expect(question).toBeHidden();
  expect(sql(`SELECT count(*) FROM account_tokens t JOIN user_accounts a ON a.id = t.account_id WHERE a.voter_id IN (5, 7)`)[0][0]).toBe("0");
  await page.getByRole("button", { name: "Terbitkan Kode" }).click();
  await page.getByRole("button", { name: "Terbitkan", exact: true }).click();
  await expect(page.getByText("2 kode diterbitkan. Dilewati: 0 masih memegang kode, 5 sudah aktif, 0 diblokir atau nonaktif, 0 tanpa akun.")).toBeVisible();

  await page.getByRole("button", { name: "Cetak Kartu" }).click();
  const cards = page.getByRole("dialog", { name: "Kartu kode aktivasi" });
  await expect(cards.getByRole("article")).toHaveCount(2);
  await page.emulateMedia({ media: "print" });
  await expect(page.getByRole("heading", { name: "Kode Aktivasi" })).toBeHidden();
  await expect(cards.getByRole("article").first()).toBeVisible();
  await page.emulateMedia({ media: null });
  await cards.getByRole("button", { name: "Kembali" }).click();

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Unduh CSV" }).click()]);
  const batchId = download.suggestedFilename().replace(/^kode-aktivasi-|\.csv$/g, "");
  const revoke = page.getByRole("button", { name: `Cabut batch ${batchId}` }); // earlier specs leave batches in the list
  const csv = readFileSync(await download.path(), "utf8");
  const links = csv.match(/https?:\/\/[^"]+/g)!;
  expect(links).toHaveLength(2);
  const link = links.find((l) => l.includes(VOTERS[0].nim))!;
  const codes = links.map((l) => new URLSearchParams(new URL(l).hash.slice(1)).get("code")!);

  const phone = await browser.newContext();
  const voter = await phone.newPage();
  await voter.goto(link);
  await voter.locator('input[name="newPassword"]').fill("sandi-pertama-1");
  await voter.locator('input[name="confirmPassword"]').fill("sandi-pertama-1");
  await voter.getByRole("button", { name: "Simpan Password" }).click();
  await expect(voter.getByText("Password berhasil disimpan")).toBeVisible();
  await loginVoter(voter, VOTERS[0].nim, "sandi-pertama-1");
  await phone.close();

  await revoke.click();
  await expect(page.getByText("1 kode yang masih berlaku pada batch ini akan dicabut")).toBeVisible();
  await page.getByRole("button", { name: "Cabut 1 Kode" }).click();
  await expect(page.getByText("1 kode dicabut.")).toBeVisible();
  await expect(revoke).toBeDisabled();

  const sent = requestLog().map((r) => `${r.url} ${r.referer ?? ""}`).join("\n").toUpperCase();
  for (const code of codes) expect(sent).not.toContain(code);
});

test("signing out with codes on the page: asked first, and staying keeps the session and the codes", async ({ page }) => {
  await loginAdmin(page);
  await page.goto("/admin/dpt");
  await page.getByRole("button", { name: "Terbitkan Kode" }).click();
  await page.getByRole("button", { name: "Terbitkan", exact: true }).click();
  const csv = page.getByRole("button", { name: "Unduh CSV" });
  await expect(csv).toBeVisible();
  const asked: string[] = [];
  page.on("dialog", (d) => {
    asked.push(d.type());
    void d.dismiss();
  });
  const logout = async () => {
    await page.locator(".admin-user").hover();
    await page.getByRole("button", { name: "Logout" }).click();
    await expect(page.getByText(/tidak dapat ditampilkan lagi setelah Anda keluar/)).toBeVisible();
  };

  await logout();
  await page.getByRole("button", { name: "Tetap di Sini" }).click();
  await expect(csv).toBeVisible();
  expect((await page.request.get("/api/v1/auth/me")).status()).toBe(200);
  const [download] = await Promise.all([page.waitForEvent("download"), csv.click()]);
  expect(readFileSync(await download.path(), "utf8")).toContain(VOTERS[1].nim);

  // Whatever else keeps the browser on the page after the sign-out: it does not stay blank.
  await page.evaluate(() => window.addEventListener("beforeunload", (e) => e.preventDefault(), { once: true }));
  await logout();
  await page.getByRole("button", { name: "Ya, Keluar" }).click();
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  await expect(csv).toBeVisible();

  // Now nothing asks any more: the codes were given up.
  await page.locator(".admin-user").hover();
  await page.getByRole("button", { name: "Logout" }).click();
  await expect(page).toHaveURL(/\/admin\/login$/);
  expect(asked).toEqual(["beforeunload"]);
});
