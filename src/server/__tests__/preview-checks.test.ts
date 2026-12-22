// @vitest-environment node
/** POST /api/preview/checks (plan step 18): who gets past the door, in which order. What it does then: tests/integration/server/preview-checks.test.ts. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

Object.assign(process.env, {
  DATABASE_URL: "postgres://u:p@127.0.0.1:9/none",
  JWT_SECRET: "unit-test-only-jwt-secret-000000000000000",
  ACCOUNT_CODE_PEPPER: "unit-test-only-account-code-pepper-000000",
  APP_ORIGINS: "https://pemira.example.test",
  SUPABASE_URL: "http://127.0.0.1:9",
  SUPABASE_SECRET_KEY: "x",
  SUPABASE_MEDIA_BUCKET: "m",
  SUPABASE_BRANDING_BUCKET: "b",
  SUPABASE_SIGNATURE_BUCKET: "s",
  SUPABASE_IMPORT_BUCKET: "i",
});
const withTx = vi.hoisted(() => vi.fn(() => Promise.reject(new Error("the database was asked"))));
vi.mock("../db", async (original) => ({ ...(await original<typeof import("../db")>()), withTx }));
const handlers = await import("@/app/api/preview/checks/route");
const { POST } = handlers;

const SECRET = "unit-test-only-preview-check-secret-0000";
const call = async (headers: Record<string, string> = {}) => {
  const r = await POST(new Request("https://p-abc.vercel.app/api/preview/checks", { method: "POST", headers }));
  return { status: r.status, code: ((await r.json()) as { code: string }).code, cache: r.headers.get("cache-control") };
};
const right = { authorization: `Bearer ${SECRET}` };
const NOT_FOUND = { status: 404, code: "NOT_FOUND", cache: "private, no-store" };
const UNAUTHORIZED = { status: 401, code: "UNAUTHORIZED", cache: "private, no-store" };

beforeEach(() => {
  withTx.mockClear();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_ENV", "preview");
  vi.stubEnv("PREVIEW_CHECK_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("404 before anything else", () => {
  test.each([undefined, "", "production", "development", "Preview", " preview", "preview "])("VERCEL_ENV %j, even with the right secret", async (value) => {
    vi.stubEnv("VERCEL_ENV", value);
    for (const headers of [right, {}, { ...right, origin: "https://elsewhere.example" }]) expect(await call(headers)).toEqual(NOT_FOUND);
    expect(withTx).not.toHaveBeenCalled();
  });
  test.each([undefined, "", "x".repeat(31)])("no usable secret configured (%j)", async (value) => {
    vi.stubEnv("PREVIEW_CHECK_SECRET", value);
    for (const given of [`Bearer ${value ?? ""}`, "Bearer undefined", "Bearer "]) expect(await call({ authorization: given })).toEqual(NOT_FOUND);
    expect(withTx).not.toHaveBeenCalled();
  });
});

test.each(["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)("%s: 404 outside a preview, and nothing but 404 or 401 on one", async (method) => {
  const ask = async (headers: Record<string, string>) => (await handlers[method](new Request("https://p.example/api/preview/checks", { method, headers }))).status;
  expect(await ask(right)).toBe(404);
  expect(await ask({})).toBe(401);
  vi.stubEnv("VERCEL_ENV", "production");
  for (const headers of [{}, right]) expect(await ask(headers)).toBe(404);
  expect(withTx).not.toHaveBeenCalled();
});

describe("then 401 without the secret", () => {
  test.each([undefined, SECRET, `bearer ${SECRET}`, `Bearer ${SECRET}x`, `Bearer ${SECRET.slice(0, -1)}`, `Basic ${SECRET}`])("%j", async (given) => {
    expect(await call(given ? { authorization: given } : {})).toEqual(UNAUTHORIZED);
    // A session or an allowed origin is no substitute.
    expect(await call({ ...(given ? { authorization: given } : {}), cookie: `pemira_access=${SECRET}`, origin: "https://p-abc.vercel.app" })).toEqual(UNAUTHORIZED);
    expect(withTx).not.toHaveBeenCalled();
  });
});

test("the secret opens it without an Origin header, which the callers do not send", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const headers of [right, { ...right, origin: "https://elsewhere.example" }]) expect(await call(headers)).toMatchObject({ status: 503, code: "DATABASE_CHECK_FAILED" });
  expect(withTx).toHaveBeenCalledTimes(2);
});
