/**
 * Next-mode copy of ../90-admin-election-phase.spec.ts (plan step 24): the admin settings page recognises an open
 * election, and voting is opened and closed from it. Needs admin sign-in through the UI with cookie sessions
 * (plan step 16).
 *
 * Seeds directly (tests/e2e/README.md): the target seed's election 2 is put in CAMPAIGN before its voting window, election 7 in DRAFT inside it.
 */
import { expect, test, type Page } from "@playwright/test";
import pg from "pg";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { asAccount } from "../support/helpers";
import { urls } from "../support/stack-next";

const OPEN_ELECTION_ID = TARGET_SEED.openElectionId;
const PHASE_ELECTION_ID = 2;
const DRAFT_ELECTION_ID = 7;

async function sql<R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []): Promise<R[]> {
  const c = new pg.Client({ connectionString: urls.database });
  await c.connect();
  try {
    return (await c.query<R>(text, params)).rows;
  } finally {
    await c.end();
  }
}
const election = async (id: number) =>
  (await sql<{ status: string; admin_closed_at: Date | null }>("SELECT status::text AS status, admin_closed_at FROM elections WHERE id = $1", [id]))[0];
const electionStatus = async (id: number) => (await election(id)).status;
const activeElection = async () => (await sql<{ value: string }>("SELECT value FROM app_settings WHERE key = 'active_election_id'"))[0].value;

async function openSettings(page: Page) {
  await page.goto("/admin/login");
  await page.locator('input[autocomplete="username"]').fill(TARGET_SEED.accounts.ADMIN.username);
  await page.locator('input[autocomplete="current-password"]').fill(FIXTURE_PASSWORD);
  await page.getByRole("button", { name: "Masuk", exact: true }).click();
  await expect(page).toHaveURL(/\/admin$/);
  await page.goto("/admin/pengaturan");
}

async function activate(page: Page, id: number) {
  await page.locator("select").first().selectOption({ value: String(id) });
  await page.getByRole("button", { name: "Set sebagai Pemilu Aktif" }).click();
  await expect(page.getByText(`Pemilu aktif diubah ke ID ${id}.`)).toBeVisible();
  await expect.poll(activeElection).toBe(String(id));
}

test.describe("admin: election phase change", () => {
  test.beforeAll(async () => {
    const inWindow = "voting_start_at = now() - interval '1 hour', voting_end_at = now() + interval '1 day'";
    await sql(
      `UPDATE elections SET status = 'CAMPAIGN', admin_closed_at = NULL,
         voting_start_at = now() + interval '1 hour', voting_end_at = now() + interval '1 day' WHERE id = $1`,
      [PHASE_ELECTION_ID],
    );
    await sql(`UPDATE elections SET status = 'DRAFT', admin_closed_at = NULL, ${inWindow} WHERE id = $1`, [DRAFT_ELECTION_ID]);
  });

  test.afterAll(async () => {
    await sql("UPDATE app_settings SET value = $1 WHERE key = 'active_election_id'", [String(OPEN_ELECTION_ID)]);
  });

  test("an open election is shown as open with 'Tutup Voting Sekarang'; opening it again is refused", async ({ page }) => {
    expect(await electionStatus(OPEN_ELECTION_ID)).toBe("VOTING_OPEN");
    await openSettings(page);
    await expect(page.getByRole("button", { name: "Tutup Voting Sekarang" })).toBeVisible();
    await expect(page.locator(".settings-hero .status-chip")).toHaveText("Voting Dibuka");

    const res = await page.request.post(`/api/v1/admin/elections/${OPEN_ELECTION_ID}/actions/open-voting`, {
      headers: await asAccount(page.request),
    });
    expect(res.status()).toBe(400);
    expect((await res.json()).code).toBe("ELECTION_ALREADY_OPENED");
    expect(await electionStatus(OPEN_ELECTION_ID)).toBe("VOTING_OPEN");
  });

  test("a draft whose voting start has come is open without anyone pressing the button", async ({ page }) => {
    await openSettings(page);
    try {
      await activate(page, DRAFT_ELECTION_ID);
      await expect(page.locator(".settings-hero .status-chip")).toHaveText("Voting Dibuka");
      await expect(page.getByRole("button", { name: "Tutup Voting Sekarang" })).toBeVisible();
      expect(await electionStatus(DRAFT_ELECTION_ID)).toBe("VOTING_OPEN");
    } finally {
      await activate(page, OPEN_ELECTION_ID);
    }
  });

  test("switch to the phase election, open and then close its voting from the settings page, switch back", async ({ page }) => {
    await openSettings(page);
    try {
      await activate(page, PHASE_ELECTION_ID);
      await expect(page.locator(".settings-hero .status-chip")).toHaveText("Kampanye");

      // Cancelling the confirmation changes nothing.
      await page.getByRole("button", { name: "Buka Voting Sekarang" }).click();
      await page.getByRole("button", { name: "Nanti saja" }).click();
      expect(await electionStatus(PHASE_ELECTION_ID)).toBe("CAMPAIGN");

      // The start comes while the page stays open: nothing has read the election since, so the button opens it.
      await sql("UPDATE elections SET voting_start_at = now() - interval '1 minute' WHERE id = $1", [PHASE_ELECTION_ID]);
      await page.getByRole("button", { name: "Buka Voting Sekarang" }).click();
      await page.getByRole("button", { name: "Buka Voting", exact: true }).click();
      await expect(page.getByText("Voting dibuka.")).toBeVisible();
      await expect.poll(() => electionStatus(PHASE_ELECTION_ID)).toBe("VOTING_OPEN");

      // Close voting now.
      await page.getByRole("button", { name: "Tutup Voting Sekarang" }).click();
      await page.getByRole("button", { name: "Tutup Voting", exact: true }).click();
      await expect(page.getByText("Voting berhasil ditutup.")).toBeVisible();
      await expect.poll(() => electionStatus(PHASE_ELECTION_ID)).toBe("VOTING_CLOSED");
      expect((await election(PHASE_ELECTION_ID)).admin_closed_at).not.toBeNull();

      const audit = await sql<{ action: string }>(
        "SELECT action FROM admin_audit_log WHERE entity_type = 'election' AND entity_id = $1 ORDER BY id",
        [String(PHASE_ELECTION_ID)],
      );
      expect(audit.map((a) => a.action)).toEqual(["election.open_voting", "election.close_voting", "election.seal"]);
    } finally {
      await activate(page, OPEN_ELECTION_ID);
    }
    expect(await electionStatus(OPEN_ELECTION_ID)).toBe("VOTING_OPEN");
  });
});
