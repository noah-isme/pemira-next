import { expect, test } from "@playwright/test";
import { accounts, loginAdmin, loginVoter, submitAdminLogin } from "../support/helpers";

// Route groups (src/router/routes.ts): voter (requiresAuth), admin (requiresAdminAuth), tps-panel (fix (d)),
// public-only. Each group redirects as the legacy SPA did; the redirect target is the assertion. The redirects of
// the protected groups happen at the HTTP level (src/proxy.ts); 51-sessions.spec.ts asserts that without a browser.
const voterRoutes = ["/dashboard", "/dashboard/riwayat", "/dashboard/kandidat", "/dashboard/profil", "/voting", "/voting-tps"];
const adminRoutes = ["/admin", "/admin/kandidat", "/admin/dpt", "/admin/dpt/import", "/admin/tps", "/admin/pengaturan", "/admin/monitoring", "/admin/users"];
const tpsPanelRoutes = [
  "/tps-panel",
  "/tps-panel/riwayat",
  "/tps-panel/scan-qr",
  "/tps-panel/checkin-success",
  "/tps-panel/detail/1",
  "/tps-panel/settings",
];
const publicOnlyRoutes = ["/login", "/register", "/reset-password"];
const publicRoutes = ["/", "/kandidat", "/jadwal", "/tentang", "/kontak", "/panduan", "/hasil", "/admin/login"];

const path = (u: URL) => u.pathname;

test.describe("guard: voter routes", () => {
  for (const route of voterRoutes) {
    test(`signed out ${route} -> /login`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL((u) => path(u) === "/login");
    });
  }

  test("a voter session reaches voter routes", async ({ page }) => {
    await loginVoter(page, accounts.lecturer);
    await page.goto("/dashboard/profil");
    await expect(page).toHaveURL((u) => path(u) === "/dashboard/profil");
  });

  test("a voter session does not open the admin area (-> /admin/login)", async ({ page }) => {
    await loginVoter(page, accounts.lecturer);
    await page.goto("/admin/kandidat");
    await expect(page).toHaveURL((u) => path(u) === "/admin/login");
  });
});

test.describe("guard: admin routes", () => {
  for (const route of adminRoutes) {
    test(`signed out ${route} -> /admin/login`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL((u) => path(u) === "/admin/login");
    });
  }

  test("an admin session reaches the admin area", async ({ page }) => {
    await loginAdmin(page);
    await expect(page.getByRole("link", { name: "Kandidat" }).first()).toBeVisible();
  });

  test("a voter account signing in at /admin/login stays there, signed out", async ({ page }) => {
    await submitAdminLogin(page, accounts.lecturer);
    // The credentials are right, but the role has no admin page: said so, and signed out again.
    await expect(page.getByRole("alert").filter({ hasText: "tidak memiliki akses" })).toBeVisible();
    await expect(page).toHaveURL((u) => path(u) === "/admin/login");
    await expect(page.getByRole("heading", { name: "Login Admin" })).toBeVisible();
  });
});

test.describe("guard: /tps-panel routes (fix (d): TPS_OPERATOR, ADMIN, SUPER_ADMIN only)", () => {
  for (const route of tpsPanelRoutes) {
    test(`signed out ${route} -> /admin/login`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL((u) => path(u) === "/admin/login");
    });
  }

  test("a voter (STUDENT) session is redirected from every /tps-panel route", async ({ page }) => {
    await loginVoter(page, accounts.voterExtra);
    for (const route of tpsPanelRoutes) {
      await page.goto(route);
      await expect(page, route).toHaveURL((u) => path(u) === "/admin/login");
    }
  });

  for (const [label, username] of [
    ["TPS_OPERATOR", accounts.operator],
    ["ADMIN", accounts.admin],
  ] as const) {
    test(`a ${label} session renders every /tps-panel route (deep link)`, async ({ page }) => {
      await loginAdmin(page, username);
      for (const route of tpsPanelRoutes) {
        await page.goto(route);
        await expect(page.locator(".tps-panel-page, .tps-panel-shell, .panel-shell").first(), route).toBeVisible();
        await expect(page, route).toHaveURL((u) => path(u) === route);
      }
    });
  }
});

test.describe("guard: public-only routes", () => {
  for (const route of publicOnlyRoutes) {
    test(`signed out ${route} renders (no redirect)`, async ({ page }) => {
      await page.goto(route);
      await expect(page).toHaveURL((u) => path(u) === route);
    });

    test(`voter session on ${route} -> /dashboard`, async ({ page }) => {
      await loginVoter(page, accounts.lecturer);
      await page.goto(route);
      await expect(page).toHaveURL((u) => path(u) === "/dashboard");
    });
  }
});

test.describe("guard: public routes stay public", () => {
  for (const route of publicRoutes) {
    test(`signed out ${route} renders (no redirect)`, async ({ page }) => {
      const res = await page.goto(route);
      expect(res?.status()).toBe(200);
      await expect(page).toHaveURL((u) => path(u) === route);
    });
  }

  test("an unknown URL renders the landing page instead of an error (not-found parity)", async ({ page }) => {
    await page.goto("/");
    const landingHeading = (await page.locator("h1").first().innerText()).trim();
    expect(landingHeading.length).toBeGreaterThan(0);
    await page.goto("/no-such-page-e2e");
    await expect(page.locator("h1").first()).toHaveText(landingHeading);
    await expect(page.locator("body")).not.toContainText("This page could not be found");
  });
});
