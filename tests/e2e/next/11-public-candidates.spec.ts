/** The public candidate pages show the active election, also when it is not the configured default (election 1). */
import { expect, test } from "@playwright/test";
import { sql } from "../support/helpers";

const activate = (id: number) => sql(`UPDATE app_settings SET value = '${id}' WHERE key = 'active_election_id'`);

test.describe("public candidates of a non-default active election", () => {
  test.afterAll(() => {
    activate(1);
  });

  test("list, landing preview and detail show election 6, and a candidate of election 1 is not found", async ({ page }) => {
    activate(6);
    const asked: string[] = [];
    page.on("request", (r) => {
      const election = /\/elections\/(\d+)\/candidates/.exec(new URL(r.url()).pathname)?.[1];
      if (election) asked.push(election);
    });

    await page.goto("/kandidat");
    await expect(page.locator(".kandidat-card")).toHaveCount(2);
    await expect(page.getByText("Calon Rekap Satu")).toBeVisible();
    await expect(page.getByText("Calon Satu - Wakil Satu")).toHaveCount(0);

    await page.locator(".kandidat-card").first().getByRole("button", { name: "Lihat Profil" }).click();
    await expect(page).toHaveURL(/\/kandidat\/detail\/4$/);
    await expect(page.getByRole("heading", { name: "Calon Rekap Satu" })).toBeVisible();
    await expect(page.getByText("Visi rekap satu")).toBeVisible();

    await page.goto("/");
    await expect(page.locator("#kandidat").getByText("Calon Rekap Dua")).toBeVisible();

    await page.goto("/kandidat/detail/1");
    await expect(page.getByText("Kandidat tidak ditemukan")).toBeVisible();
    expect(new Set(asked)).toEqual(new Set(["6"]));
  });

  test("an active election without candidates says so", async ({ page }) => {
    activate(2);
    await page.goto("/kandidat");
    await expect(page.getByText("Belum ada kandidat")).toBeVisible();
  });
});
