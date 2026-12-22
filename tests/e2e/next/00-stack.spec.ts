/**
 * Smoke test of the Next-mode stack itself (plan step 11): Next.js without the Go API, the target schema on
 * Docker Postgres, and the storage stand-in accepting a browser upload from the app's origin with the real
 * bucket limits.
 */
import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { projectRoot, STORAGE_KEY, urls } from "../support/stack-next";

const buckets = JSON.parse(fs.readFileSync(path.join(projectRoot, "db/storage/buckets.json"), "utf8")).buckets;
const importBucket: string = buckets.imports.default;

async function signedUploadUrl(key: string) {
  const r = await fetch(`${urls.storage}/storage/v1/object/upload/sign/${importBucket}/${key}`, {
    method: "POST",
    headers: { authorization: `Bearer ${STORAGE_KEY}` },
  });
  expect(r.status).toBe(200);
  const { url } = (await r.json()) as { url: string };
  return `${urls.storage}/storage/v1${url}`;
}

test("the app is served by Next.js and /api/v1 is not proxied to a Go API", async ({ page, request }) => {
  await page.goto("/");
  await expect(page).toHaveTitle(/.+/);
  // A route that is never ported (candidate QR codes, DEV-C3): 404, with no Go API to forward to.
  const api = await request.get("/api/v1/elections/1/qr-codes");
  expect(api.status()).toBe(404);
});

test("an unknown /api/v1 path answers the not-found envelope for every method, and a known one still answers itself", async ({ request }) => {
  const headers = { origin: urls.next };
  for (const path of ["/api/v1/nope", "/api/v1/analytics/a/b/c", "/api/v1/auth/register/student"]) {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      const r = await request.fetch(path, { method, headers });
      expect([method, path, r.status()]).toEqual([method, path, 404]);
      expect(r.headers()["content-type"]).toContain("application/json");
      expect(await r.json()).toEqual({ code: "NOT_FOUND", message: "Tidak ditemukan." });
    }
  }
  expect((await request.get("/api/v1/elections/current")).status()).toBe(200);
  // A known path with a method it does not have is not an unknown path.
  expect((await request.delete("/api/v1/elections/current", { headers })).status()).toBe(405);
});

test("the public reads of step 20 are served natively with the public caching policy", async ({ request }) => {
  const current = await request.get("/api/v1/elections/current");
  expect(current.status()).toBe(200);
  expect(await current.json()).toMatchObject({ id: 1, status: "VOTING_OPEN", current_phase: "VOTING" });
  expect(current.headers()["cache-control"]).toBe("public, s-maxage=10, stale-while-revalidate=30");
  const candidates = await request.get("/api/v1/elections/1/candidates");
  expect(candidates.status()).toBe(200);
  const body = await candidates.text();
  expect(body).toContain("Calon Satu");
  expect(body).not.toMatch(/stats|total_votes|percentage/);
});

test("GET /health and GET /api/v1 are served natively (plan step 13)", async ({ request }) => {
  const health = await request.get("/health");
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ data: { status: "ok" } });
  expect(health.headers()["cache-control"]).toBe("private, no-store");
  const root = await request.get("/api/v1");
  expect(root.status()).toBe(200);
  expect(await root.json()).toEqual({ data: { message: "PEMIRA API v1" } });
  expect(root.headers()["cache-control"]).toMatch(/^public, s-maxage=60/);
  expect(root.headers()["x-request-id"]).toBeTruthy();
});

test("the database has the target schema and the target seed", async () => {
  const c = new pg.Client({ connectionString: urls.database });
  await c.connect();
  try {
    const applied = (await c.query("SELECT filename FROM public.pemira_schema_migrations ORDER BY filename")).rows.map((r) => r.filename);
    expect(applied[0]).toBe("0001_init.sql");
    const v = (await c.query("SELECT current_setting('server_version_num')::int AS v")).rows[0].v;
    expect(Math.floor(v / 10000)).toBe(17);
    const seeded = (await c.query("SELECT count(*)::int AS n FROM public.elections WHERE id BETWEEN 1 AND 8")).rows[0].n;
    expect(seeded).toBe(8);
  } finally {
    await c.end();
  }
});

test("a browser on the app's origin uploads a roll CSV to a signed URL; wrong type and oversize are refused", async ({ page }) => {
  await page.goto("/");
  const origin = new URL(page.url()).origin;
  const ok = await signedUploadUrl("e2e/roll.csv");
  const badType = await signedUploadUrl("e2e/roll.xlsx");
  const tooBig = await signedUploadUrl("e2e/big.csv");
  const limit: number = buckets.imports.fileSizeLimit;

  const results = await page.evaluate(
    async ({ ok, badType, tooBig, limit }) => {
      const put = async (url: string, body: BlobPart, type: string) => {
        const r = await fetch(url, { method: "PUT", headers: { "content-type": type, "x-upsert": "false" }, body: new Blob([body]) });
        return { status: r.status, body: await r.json() };
      };
      return {
        ok: await put(ok, "nim,name\n2000000001,Contoh\n", "text/csv"),
        // what a browser on Windows reports for a .csv when the client does not set the type itself
        badType: await put(badType, "nim,name\n", "application/vnd.ms-excel"),
        tooBig: await put(tooBig, new Uint8Array(limit + 1), "text/csv"),
      };
    },
    { ok, badType, tooBig, limit },
  );
  expect(origin).toBe(urls.next);
  expect(results.ok.status).toBe(200);
  expect(results.ok.body.Key).toBe(`${importBucket}/e2e/roll.csv`);
  expect(results.badType).toMatchObject({ status: 400, body: { statusCode: "415", code: "InvalidMimeType" } });
  expect(results.tooBig).toMatchObject({ status: 400, body: { statusCode: "413", code: "EntityTooLarge" } });

  const stored = (await (await fetch(`${urls.storage}/__uploads`)).json()) as { path: string; contentType: string }[];
  expect(stored).toContainEqual(expect.objectContaining({ path: `${importBucket}/e2e/roll.csv`, contentType: "text/csv" }));
});
