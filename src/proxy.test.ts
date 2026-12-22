// @vitest-environment node
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { beforeAll, describe, expect, it } from "vitest";
import { areaOf } from "./config/access";
import { config, proxy, PROXY_HEADER } from "./proxy";
import { appRoutes } from "./router/routes";
import { ACCESS_COOKIE, REFRESH_COOKIE, signAccessToken, type UserRole } from "./server/auth/token";

const ORIGIN = "https://pemira.example";
const invoked = (path: string) => unstable_doesMiddlewareMatch({ config, url: path });
const concrete = (path: string) => path.replace(/:id/g, "7");
const isPublic = (group: string) => group === "public" || group === "public-only";
const protectedPages = appRoutes.filter((r) => !isPublic(r.group));

beforeAll(() => {
  Object.assign(process.env, {
    DATABASE_URL: "postgres://u:p@localhost:5432/x",
    JWT_SECRET: "unit-test-jwt-secret-0123456789abcdef",
    ACCOUNT_CODE_PEPPER: "unit-test-pepper-0123456789abcdef0123",
    APP_ORIGINS: ORIGIN,
    SUPABASE_URL: "https://storage.example",
    SUPABASE_SECRET_KEY: "x",
    SUPABASE_MEDIA_BUCKET: "m",
    SUPABASE_BRANDING_BUCKET: "b",
    SUPABASE_SIGNATURE_BUCKET: "s",
    SUPABASE_IMPORT_BUCKET: "i",
  });
});

const token = (role: UserRole, at = new Date()) => signAccessToken({ id: 1, role }, 1, { at });
const expired = (role: UserRole) => token(role, new Date(Date.now() - 3_600_000));

/** `next()` as null, a redirect as its path. */
async function answer(path: string, cookies: Record<string, string> = {}): Promise<string | null> {
  const cookie = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ");
  const res = await proxy(new NextRequest(`${ORIGIN}${path}`, { headers: cookie ? { cookie } : {} }));
  expect(res.headers.get(PROXY_HEADER)).toBe("1");
  expect(res.headers.get("set-cookie")).toBeNull();
  const location = res.headers.get("location");
  if (!location) return null;
  expect(res.status).toBe(303);
  expect(location.startsWith(`${ORIGIN}/`)).toBe(true);
  return location.slice(ORIGIN.length);
}

describe("matcher", () => {
  it.each(appRoutes.map((r) => [concrete(r.path), r.group] as const))("%s (%s)", (path, group) => {
    expect(invoked(path)).toBe(!isPublic(group));
    expect(areaOf(path) !== null).toBe(!isPublic(group));
  });

  it.each([
    "/api/v1/auth/me",
    "/api/v1/auth/refresh?next=%2Fadmin",
    "/api/v1/admin/elections/1/candidates",
    "/health",
    "/_next/static/chunks/main.js",
    "/_next/image?url=%2Flogo.png&w=64&q=75",
    "/favicon.ico",
    "/assets/images/logo-pemira.png",
    "/admin/login",
    "/admin/login?next=/admin",
    "/admin/login.rsc",
    "/no-such-page",
  ])("is not invoked for %s", (path) => expect(invoked(path)).toBe(false));

  it.each(["/admin/kandidat?page=2", "/admin.rsc", "/dashboard.rsc", "/admin/loginx", "/tps-panel/detail/9"])("is invoked for %s", (path) =>
    expect(invoked(path)).toBe(true),
  );
});

describe("proxy", () => {
  it.each(protectedPages.map((r) => [concrete(r.path), r.group] as const))("signed out: %s goes to its sign-in page", async (path, group) => {
    expect(await answer(path)).toBe(group === "voter" ? "/login" : "/admin/login");
  });

  const cases: [UserRole, string, string | null][] = [
    ["STUDENT", "/dashboard", null],
    ["LECTURER", "/voting", null],
    ["STAFF", "/voting-tps/scanner", null],
    ["STUDENT", "/admin", "/admin/login"],
    ["STUDENT", "/tps-panel", "/admin/login"],
    ["ADMIN", "/admin/kandidat", null],
    ["SUPER_ADMIN", "/admin/tps/1", null],
    ["ADMIN", "/tps-panel/riwayat", null],
    ["ADMIN", "/dashboard", "/login"],
    ["TPS_OPERATOR", "/tps-panel/scan-qr", null],
    ["TPS_OPERATOR", "/admin/tps/panel", null],
    ["TPS_OPERATOR", "/admin/kandidat", "/tps-panel"],
    ["TPS_OPERATOR", "/admin", "/tps-panel"],
    ["TPS_OPERATOR", "/voting", "/login"],
    ["PANITIA", "/admin", "/admin/login"],
    ["VIEWER", "/tps-panel", "/admin/login"],
  ];
  it.each(cases)("%s on %s -> %s", async (role, path, expected) => {
    expect(await answer(path, { [ACCESS_COOKIE]: await token(role) })).toBe(expected);
  });

  it("sends an expired, missing or forged access cookie to the refresh route when there is a refresh cookie", async () => {
    const back = "/api/v1/auth/refresh?next=%2Fadmin%2Ftps%2Fpanel%3FtpsId%3D1%26x%3Da%2520b";
    const path = "/admin/tps/panel?tpsId=1&x=a%20b";
    const forged = `${(await token("ADMIN")).slice(0, -4)}AAAA`;
    expect(await answer(path, { [ACCESS_COOKIE]: await expired("ADMIN"), [REFRESH_COOKIE]: "r" })).toBe(back);
    expect(await answer(path, { [REFRESH_COOKIE]: "r" })).toBe(back);
    expect(await answer(path, { [ACCESS_COOKIE]: forged, [REFRESH_COOKIE]: "r" })).toBe(back);
  });

  it("without a refresh cookie an unusable access cookie is no session", async () => {
    expect(await answer("/admin", { [ACCESS_COOKIE]: await expired("ADMIN") })).toBe("/admin/login");
    expect(await answer("/dashboard", { [ACCESS_COOKIE]: "x.y.z" })).toBe("/login");
  });
});
