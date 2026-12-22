/**
 * Online voting in the browser (plan step 22): sign in, pick a candidate, send, sign, receipt; then what a reload
 * shows and what a second ballot gets. The vote is asserted on the voter side and as turnout, never as a link
 * between the voter and a ballot: the database has none.
 */
import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { ELECTION_ID, asAccount, accounts, apiLogin, loginVoter, sql } from "../support/helpers";
import { STORAGE_KEY, urls } from "../support/stack-next";

const VOTER_ID = 1;
const SIGNATURE_BUCKET = "pemira-signatures";

const turnout = () => Number(sql(`SELECT count(*) FROM votes WHERE election_id = ${ELECTION_ID}`)[0][0]);
const voters = () => Number(sql(`SELECT count(*) FROM voter_status WHERE election_id = ${ELECTION_ID} AND has_voted`)[0][0]);
const voterStatus = () =>
  sql(`SELECT has_voted, voting_method, digital_signature_path FROM voter_status WHERE election_id = ${ELECTION_ID} AND voter_id = ${VOTER_ID}`)[0];

async function expectNoBallot(page: Page) {
  await expect(page.locator(".kandidat-voting-card")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Konfirmasi Pilihan" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /LANJUT KE TTD|KIRIM ULANG/ })).toHaveCount(0);
}

test.describe("voter: login -> online vote -> receipt", () => {
  // The specs share one database, and a recorded vote locks the election's candidates (30-admin-candidates):
  // election 1 goes back to the seed, where nobody has voted.
  test.beforeAll(() => {
    expect({ turnout: turnout(), voters: voters() }).toEqual({ turnout: 0, voters: 0 });
  });
  test.afterAll(() => {
    sql(`DELETE FROM votes WHERE election_id = ${ELECTION_ID}`);
    sql(
      `UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL, cast_idempotency_key_hash = NULL, digital_signature_path = NULL
        WHERE election_id = ${ELECTION_ID} AND voter_id = ${VOTER_ID}`,
    );
    sql(`UPDATE election_voters SET voted_at = NULL WHERE election_id = ${ELECTION_ID} AND voter_id = ${VOTER_ID}`);
  });

  test("a wrong password stays on /login with an error and creates no session", async ({ page, context }) => {
    await page.goto("/login");
    await page.locator('input[name="username"]').fill(accounts.voterOnline);
    await page.locator('input[name="password"]').fill("not-the-password");
    await page.getByRole("button", { name: "Masuk untuk Memilih" }).click();
    await expect(page.locator(".field-error")).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    expect((await context.cookies()).filter((c) => c.name.startsWith("pemira_"))).toEqual([]);
    expect((await page.request.get("/api/v1/auth/me")).status()).toBe(401);
  });

  test("pick, confirm, send, sign and see the receipt; a reload shows the recorded vote and no ballot", async ({ page }) => {
    const before = { turnout: turnout(), voters: voters() };
    expect(voterStatus()[0]).toBe("f");

    await loginVoter(page, accounts.voterOnline);
    await page.goto("/voting");
    await expect(page.getByText("Pilih pasangan calon Anda:")).toBeVisible();
    const cards = page.locator(".kandidat-voting-card");
    await expect(cards).toHaveCount(2);

    await cards.nth(0).click(); // selecting a card advances to the confirmation step
    await expect(page.getByRole("heading", { name: "Konfirmasi Pilihan" })).toBeVisible();
    const send = page.getByRole("button", { name: "LANJUT KE TTD" });
    await expect(send).toBeDisabled(); // confirmation checkbox is required
    await page.getByLabel("Saya menyatakan pilihan ini benar dan sadar.").check();
    const cast = page.waitForResponse((r) => r.url().endsWith("/api/v1/voting/online/cast"));
    await send.click();
    const answer = await cast;
    expect(answer.status()).toBe(200);
    expect(answer.request().headers()["idempotency-key"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The confirmation says that, how and when; never for whom.
    expect(await answer.json()).toEqual({ data: { voted: true, method: "ONLINE", voted_at: expect.any(String) } });

    await expect(page.getByRole("heading", { name: "Tanda Tangan Digital" })).toBeVisible();
    expect({ turnout: turnout(), voters: voters() }).toEqual({ turnout: before.turnout + 1, voters: before.voters + 1 });
    expect(voterStatus()).toEqual(["t", "ONLINE", ""]);

    // Left before signing: the reloaded page knows the vote and offers the signature, not a ballot.
    await page.reload();
    await expect(page.getByText(/Suara Anda tercatat pada .+ secara online\./)).toBeVisible();
    await expectNoBallot(page);
    await expect(page.getByRole("heading", { name: "Tanda Tangan Digital" })).toBeVisible();

    // An empty signature is refused in the page.
    const submit = page.getByRole("button", { name: "KIRIM SUARA SAH" });
    await submit.click();
    await expect(page.getByText("Mohon tanda tangan terlebih dahulu")).toBeVisible();
    expect(voterStatus()[2]).toBe("");

    const canvas = page.locator("canvas.sigCanvas");
    await canvas.scrollIntoViewIfNeeded();
    const box = (await canvas.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 40);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 90, { steps: 8 });
    await page.mouse.move(box.x + 220, box.y + 30, { steps: 8 });
    await page.mouse.up();
    await submit.click();

    await expect(page.getByRole("heading", { name: "Terima Kasih!" })).toBeVisible();
    // When and how it was recorded; no code, and nothing about the choice.
    const receipt = page.locator(".result-card");
    await expect(receipt).toContainText(/Tercatat pada.+Melalui\s*Online/);
    await expect(receipt).not.toContainText(/token|kode|calon|paslon/i);
    const shown = await receipt.innerText();

    // The signature is in the private bucket, and it is the drawn image, not a blank one.
    const path = voterStatus()[2];
    expect(path).toMatch(new RegExp(`^${ELECTION_ID}/[0-9a-f-]{36}\\.png$`));
    const object = `${urls.storage}/storage/v1/object/${SIGNATURE_BUCKET}/${path}`;
    expect((await fetch(object)).ok).toBe(false);
    expect((await fetch(`${urls.storage}/storage/v1/object/public/${SIGNATURE_BUCKET}/${path}`)).ok).toBe(false);
    const stored = await fetch(object, { headers: { authorization: `Bearer ${STORAGE_KEY}` } });
    expect(stored.status).toBe(200);
    expect(stored.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await stored.arrayBuffer());
    expect(png.length).toBeLessThanOrEqual(50 * 1024);
    const inked = await page.evaluate(async (base64) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const copy = document.createElement("canvas");
      copy.width = image.width;
      copy.height = image.height;
      const draw = copy.getContext("2d")!;
      draw.drawImage(image, 0, 0);
      return draw.getImageData(0, 0, copy.width, copy.height).data.filter((value, i) => i % 4 === 3 && value > 0).length;
    }, png.toString("base64"));
    expect(inked).toBeGreaterThan(100);

    // The dashboard knows the voter has voted, and a later visit to /voting has no ballot.
    await page.getByRole("link", { name: "Kembali ke Dashboard" }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(page.getByRole("heading", { name: "Anda sudah memberikan suara" })).toBeVisible();
    // Signed: a later visit and a reload show the same receipt and never ask for a signature again.
    const signedVisit = async () => {
      await expect(page.getByRole("heading", { name: "Terima Kasih!" })).toBeVisible();
      expect(await receipt.innerText()).toBe(shown);
      await expectNoBallot(page);
      await expect(page.locator("canvas.sigCanvas")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "KIRIM SUARA SAH" })).toHaveCount(0);
    };
    await page.goto("/voting");
    await signedVisit();
    await page.reload();
    await signedVisit();
    expect(voterStatus()[2]).toBe(path);
  });

  test("a second ballot for the same voter is refused by the API (409) and counts nothing", async ({ request }) => {
    const before = { turnout: turnout(), voters: voters(), status: voterStatus() };
    expect(before.status[0]).toBe("t");
    await apiLogin(request, accounts.voterOnline);
    const res = await request.post("/api/v1/voting/online/cast", {
      headers: { ...(await asAccount(request)), "Idempotency-Key": randomUUID() }, // a new ballot, not a repeat of the first one
      data: { election_id: ELECTION_ID, candidate_id: 2 },
    });
    expect(res.status()).toBe(409);
    expect(await res.json()).toMatchObject({ code: "ALREADY_VOTED", details: { method: "ONLINE", voted_at: expect.any(String) } });
    expect({ turnout: turnout(), voters: voters(), status: voterStatus() }).toEqual(before);
  });
});
