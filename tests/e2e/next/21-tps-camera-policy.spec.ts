/**
 * The camera pages against the browser's own rules (docs/tps-flow.md 10): Permissions-Policy is not stubbed here,
 * only the device is Chromium's fake one. A page may use the camera only if its document was served with
 * `camera=(self)`, so the way from any other page to a scanner has to be a full page load.
 */
import { expect, test, type Page } from "@playwright/test";
import { TPS_ID, accounts, goInApp, loginAdmin, loginVoter } from "../support/helpers";

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });

const policy = async (page: Page, path: string) => (await page.request.get(path, { maxRedirects: 0 })).headers()["permissions-policy"];

async function expectPicture(page: Page) {
  await page.getByRole("button", { name: "Mulai kamera" }).click();
  await expect.poll(() => page.locator("video.scanner-video").evaluate((v: HTMLVideoElement) => v.videoWidth)).toBeGreaterThan(0);
  await expect(page.locator("video.scanner-video")).toBeVisible();
}

test("only the three scanner pages are served with camera access; two old screens redirect", async ({ page }) => {
  await loginVoter(page, accounts.lecturer);
  expect(await policy(page, "/voting-tps/scanner")).toBe("camera=(self)");
  for (const path of ["/", "/dashboard", "/voting-tps", "/voting-tps/vote", "/api/v1/auth/me"]) expect(await policy(page, path), path).toBe("camera=()");
  const old = await page.request.get("/voting-tps/scan-candidate?a=1", { maxRedirects: 0 });
  expect([old.status(), old.headers().location]).toEqual([307, "/voting-tps/vote?a=1"]);

  await page.context().clearCookies();
  await loginAdmin(page);
  for (const path of ["/tps-panel/scan-qr", "/admin/tps/panel"]) expect(await policy(page, path), path).toBe("camera=(self)");
  for (const path of ["/tps-panel", "/admin", "/admin/tps"]) expect(await policy(page, path), path).toBe("camera=()");
  const room = await page.request.get(`/tps-panel/mode-voting?tpsId=${TPS_ID}`, { maxRedirects: 0 });
  expect([room.status(), room.headers().location]).toEqual([307, `/tps-panel?tpsId=${TPS_ID}`]);
});

test("the voter reaches a working camera from /voting-tps; a client-side navigation would not", async ({ page }) => {
  await loginVoter(page, accounts.lecturer);
  await page.goto("/voting-tps");
  await page.getByRole("button", { name: "Pindai QR TPS" }).click();
  await expect(page).toHaveURL(/\/voting-tps\/scanner$/);
  await expectPicture(page);

  await page.goto("/dashboard");
  await goInApp(page, "/voting-tps/scanner");
  await page.getByRole("button", { name: "Mulai kamera" }).click();
  await expect(page.getByText("Kamera belum tersedia")).toBeVisible();
  await page.getByRole("button", { name: "Coba lagi" }).click(); // reloads the page with its own policy
  await expectPicture(page);
});

test("the operator and the admin reach a working camera", async ({ page }) => {
  await loginAdmin(page, accounts.operator);
  await page.getByRole("button", { name: "Pindai QR pemilih" }).click();
  await expect(page).toHaveURL(new RegExp(`/tps-panel/scan-qr\\?tpsId=${TPS_ID}$`));
  await expectPicture(page);

  await page.context().clearCookies();
  await loginAdmin(page);
  await page.goto(`/admin/tps/${TPS_ID}`);
  await page.getByRole("button", { name: "Buka Panel TPS" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/tps/panel\\?tpsId=${TPS_ID}$`));
  await expectPicture(page);
});
