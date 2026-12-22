/**
 * Cookie sessions in the browser (plan step 16): HTTP-level redirects, where the proxy function runs, no token
 * within reach of a script, silent refresh (also before an upload), reloads, roles, sign-out.
 */
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { SignJWT, decodeJwt } from "jose";
import { appRoutes } from "../../../src/router/routes";
import { accounts, apiLogin, loginAdmin, loginVoter, makePng, sql, submitAdminLogin } from "../support/helpers";
import { JWT_SECRET, urls } from "../support/stack-next";

const PROXY_HEADER = "x-pemira-proxy";
const concrete = (path: string) => path.replace(/:id/g, "1");
const protectedPages = appRoutes.filter((r) => ["voter", "admin", "tps-panel"].includes(r.group));
const publicPages = appRoutes.filter((r) => ["public", "public-only"].includes(r.group));

const cookie = async (context: BrowserContext, name: string) => (await context.cookies()).find((c) => c.name === name);

/** Replaces the access cookie by the same token, expired an hour ago: what 15 minutes of waiting would leave. */
async function expireAccess(context: BrowserContext): Promise<string> {
  const c = await cookie(context, "pemira_access");
  if (!c) throw new Error("no access cookie");
  const past = Math.floor(Date.now() / 1000) - 3600;
  const value = await new SignJWT({ ...decodeJwt(c.value), iat: past - 900, exp: past })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new TextEncoder().encode(JWT_SECRET));
  await context.addCookies([{ ...c, value }]);
  return value;
}

const isDocument = (page: Page, seen: string[]) =>
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) seen.push(new URL(f.url()).pathname);
  });

test.describe("HTTP level (no script runs)", () => {
  for (const r of protectedPages) {
    const path = concrete(r.path);
    test(`signed out GET ${path} is a redirect`, async ({ request }) => {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.status()).toBe(303);
      expect(new URL(res.headers().location, urls.next).pathname).toBe(r.group === "voter" ? "/login" : "/admin/login");
      expect(res.headers()[PROXY_HEADER]).toBe("1");
      expect(res.headers()["cache-control"]).toBe("private, no-store");
    });
  }

  test("the proxy function is not invoked for public pages, /admin/login, the API or static assets", async ({ request, page }) => {
    const asset = await page.goto("/").then(() => page.locator('script[src^="/_next/static/"]').first().getAttribute("src"));
    const paths = [
      ...publicPages.map((r) => concrete(r.path)),
      asset!,
      "/images/logo%20kpu.png",
      "/health",
      "/api/v1",
      "/api/v1/elections/current",
      "/api/v1/auth/me",
    ];
    expect(paths).toContain("/admin/login");
    for (const path of paths) {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.headers()[PROXY_HEADER], path).toBeUndefined();
      expect(res.status(), path).toBe(path === "/api/v1/auth/me" ? 401 : 200);
    }
  });

  test("a TPS operator is turned away from /admin/kandidat and may open the panel", async ({ request }) => {
    await apiLogin(request, accounts.operator);
    const denied = await request.get("/admin/kandidat", { maxRedirects: 0 });
    expect(denied.status()).toBe(303);
    expect(new URL(denied.headers().location, urls.next).pathname).toBe("/tps-panel");
    for (const path of ["/tps-panel", "/admin/tps/panel"]) {
      expect((await request.get(path, { maxRedirects: 0 })).status(), path).toBe(200);
    }
  });
});

test("after sign-in no token is readable by a script", async ({ page, context }) => {
  await loginAdmin(page);
  await expect(page.getByRole("link", { name: "Kandidat" }).first()).toBeVisible();
  const readable = await page.evaluate(() => JSON.stringify({ cookie: document.cookie, local: { ...localStorage }, session: { ...sessionStorage } }));
  for (const name of ["pemira_access", "pemira_refresh"]) {
    const c = await cookie(context, name);
    expect(c).toMatchObject({ httpOnly: true, secure: true, sameSite: "Lax" });
    expect(readable).not.toContain(name);
    expect(readable).not.toContain(c!.value);
  }
  expect(readable).not.toMatch(/eyJ[\w-]+\.|adminAuth|currentUser|access_token/);
});

test("a TPS operator lands on /tps-panel", async ({ page }) => {
  await submitAdminLogin(page, accounts.operator);
  await expect(page).toHaveURL((u) => u.pathname === "/tps-panel");
  await expect(page.locator(".tps-panel-page").first()).toBeVisible();
  await page.goto("/admin/kandidat");
  await expect(page).toHaveURL((u) => u.pathname === "/tps-panel");
});

test("reloading an admin page never passes through /admin/login, with a fresh or an expired access token", async ({ page, context }) => {
  await loginAdmin(page);
  await page.goto("/admin/dpt");
  const seen: string[] = [];
  isDocument(page, seen);
  await page.reload();
  await expect(page.locator(".admin-sidebar")).toBeVisible();
  const old = await expireAccess(context);
  await page.reload();
  await expect(page.locator(".admin-sidebar")).toBeVisible();
  expect(new Set(seen)).toEqual(new Set(["/admin/dpt"]));
  expect((await cookie(context, "pemira_access"))!.value).not.toBe(old);
});

test("an API call after the access token expired is refreshed silently", async ({ page, context }) => {
  await loginVoter(page, accounts.voterExtra);
  await page.goto("/dashboard/bantuan");
  await expect(page).toHaveURL(/bantuan$/);
  await page.waitForLoadState("networkidle");
  await expireAccess(context);
  const refreshed = page.waitForResponse((r) => r.url().endsWith("/api/v1/auth/refresh") && r.request().method() === "POST");
  // Another tab signed in: the page asks /auth/me again, and that call meets the expired token.
  await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: "pemira.signedIn", newValue: "1" })));
  expect((await refreshed).status()).toBe(200);
  await page.goto("/dashboard/profil");
  await expect(page).toHaveURL(/\/dashboard\/profil$/);
});

test("a file upload survives the expiry of the access token and is sent once", async ({ page, context }) => {
  await loginAdmin(page);
  // Settled: the page has read the election and its logos, so the upload is the next request.
  const branding = page.waitForResponse((r) => r.url().endsWith("/branding"));
  await page.goto("/admin/pengaturan");
  await branding;
  const input = page.locator('input[type="file"]').first();
  await input.setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: makePng() });
  await expect(page.locator('img[src^="blob:"]').first()).toBeVisible();
  await expireAccess(context);

  const sent: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.endsWith("/auth/refresh") || (r.method() === "POST" && path.includes("/branding/logo/"))) sent.push(path.split("/").at(-1)!);
  });
  const uploaded = page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/branding/logo/"));
  await page.getByRole("button", { name: /Simpan (Branding|Logo)/i }).first().click();
  expect((await uploaded).ok()).toBe(true);
  expect(sent).toEqual(["refresh", "primary"]);
  await expect(page).toHaveURL(/\/admin\/pengaturan$/);
});

test("signing out revokes the session on the server and clears both cookies", async ({ page, context }) => {
  await loginAdmin(page);
  await expect(page.locator(".admin-sidebar")).toBeVisible();
  const before = await context.cookies();
  const session = decodeJwt((await cookie(context, "pemira_access"))!.value).sid;
  await page.locator(".avatar-button").hover();
  await page.getByRole("button", { name: "Logout" }).click();
  await expect(page).toHaveURL((u) => u.pathname === "/admin/login");
  expect((await context.cookies()).filter((c) => c.name.startsWith("pemira_"))).toEqual([]);
  expect(sql(`SELECT revoked_at IS NOT NULL FROM user_sessions WHERE id = ${session}`)).toEqual([["t"]]);
  // The old cookies are worthless.
  await context.addCookies(before);
  expect((await page.request.get("/api/v1/auth/me")).status()).toBe(401);
});

test("a session revoked while a page is open: the next call sends the user to the sign-in page", async ({ page, context }) => {
  await loginAdmin(page);
  await page.goto("/admin/dpt");
  await expect(page.locator(".admin-sidebar")).toBeVisible();
  const session = decodeJwt((await cookie(context, "pemira_access"))!.value).sid;
  sql(`UPDATE user_sessions SET revoked_at = now() WHERE id = ${session}`);
  await page.getByRole("link", { name: "Pengaturan" }).first().click();
  await expect(page).toHaveURL((u) => u.pathname === "/admin/login");
  await page.goto("/admin");
  await expect(page).toHaveURL((u) => u.pathname === "/admin/login");
});
