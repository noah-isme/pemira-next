// @vitest-environment node
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { CommitConstraintError, DbUnavailableError, PoolQueryInsideTransactionError } from "../db";
import { allowedOrigins, ApiError, conflict, fail, ok, publicShort, route, sameOriginPath, toErrorResponse, tooManyRequests } from "../http";

// The server env is read (once) by the Origin guard of non-GET requests.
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

const quiet = () => {};

describe("envelope", () => {
  test("success is { data } with application/json", async () => {
    const r = ok({ status: "ok" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(await r.json()).toEqual({ data: { status: "ok" } });
  });
  test("error is { code, message } and carries details only when given (Go omitempty)", async () => {
    expect(await fail(404, "NOT_FOUND", "x").json()).toEqual({ code: "NOT_FOUND", message: "x" });
    expect(await fail(422, "VALIDATION_ERROR", "x", null).json()).toEqual({ code: "VALIDATION_ERROR", message: "x" });
    expect(await fail(422, "VALIDATION_ERROR", "x", { f: 1 }).json()).toEqual({ code: "VALIDATION_ERROR", message: "x", details: { f: 1 } });
  });
});

describe("error mapping", () => {
  test("ApiError keeps status, code, message, details and headers", async () => {
    const r = toErrorResponse(conflict("ALREADY_VOTED", "Anda sudah memberikan suara pada pemilu ini."), "rid", quiet);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ code: "ALREADY_VOTED", message: "Anda sudah memberikan suara pada pemilu ini." });
    const t = toErrorResponse(tooManyRequests(1.2), "rid", quiet);
    expect(t.status).toBe(429);
    expect(t.headers.get("retry-after")).toBe("2");
  });
  test("an unavailable database is 503 with Retry-After", async () => {
    const r = toErrorResponse(new DbUnavailableError("database unavailable: no client", 3), "rid", quiet);
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("3");
    expect((await r.json()).code).toBe("SERVICE_UNAVAILABLE");
  });
  test("a constraint refused at COMMIT (deferred 23503) is 409 CONSTRAINT_CONFLICT naming the constraint", async () => {
    const pgErr = Object.assign(new Error("insert or update violates foreign key"), { code: "23503", constraint: "voter_status_election_voter_fkey", table: "voter_status" });
    const e = new CommitConstraintError(pgErr);
    expect(e).toMatchObject({ code: "23503", constraint: "voter_status_election_voter_fkey", table: "voter_status" });
    const r = toErrorResponse(e, "rid", quiet);
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ code: "CONSTRAINT_CONFLICT", message: "Perubahan ditolak karena masih dirujuk oleh data lain.", details: { constraint: "voter_status_election_voter_fkey" } });
  });
  test("a ZodError is 422 VALIDATION_ERROR with the issues", async () => {
    const parsed = z.object({ election_id: z.number() }).safeParse({});
    const r = toErrorResponse(parsed.error, "rid", quiet);
    expect(r.status).toBe(422);
    const b = await r.json();
    expect(b.code).toBe("VALIDATION_ERROR");
    expect(b.details[0].field).toBe("election_id");
  });
  test("anything else is Go's generic 500, without the internal text, and is logged with the request id", async () => {
    const lines: string[] = [];
    const r = toErrorResponse(new Error("relation secret_table does not exist"), "req-1", (l) => lines.push(l));
    expect(r.status).toBe(500);
    expect(await r.json()).toEqual({ code: "INTERNAL_ERROR", message: "Terjadi kesalahan pada sistem." });
    expect(lines[0]).toMatch(/req-1 500 relation secret_table/);
    toErrorResponse(new PoolQueryInsideTransactionError("query()"), "req-2", (l) => lines.push(l));
    expect(lines[1]).toMatch(/PoolQueryInsideTransactionError/);
  });
});

describe("route wrapper and caching policy", () => {
  const req = (headers: Record<string, string> = {}, method = "GET") => new Request("http://localhost/api/v1/x", { method, headers });

  test("default policy is private, no-store; params are resolved; request id echoed", async () => {
    const h = route<{ id: string }>((_r, ctx) => ok({ id: ctx.params.id, rid: ctx.requestId }));
    const r = await h(req({ "x-vercel-id": "sin1::abc-123" }), { params: Promise.resolve({ id: "7" }) });
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(r.headers.get("x-request-id")).toBe("sin1::abc-123");
    expect(await r.json()).toEqual({ data: { id: "7", rid: "sin1::abc-123" } });
  });
  test("a public GET gets s-maxage with stale-while-revalidate", async () => {
    const h = route(() => ok(1), { cache: publicShort(10, 30) });
    expect((await h(req())).headers.get("cache-control")).toBe("public, s-maxage=10, stale-while-revalidate=30");
  });
  test("a public policy is ignored for a request with credentials, for errors and for non-GET", async () => {
    const h = route(() => ok(1), { cache: publicShort() });
    expect((await h(req({ authorization: "Bearer x" }))).headers.get("cache-control")).toBe("private, no-store");
    expect((await h(req({ cookie: "a=1; pemira_at=x" }))).headers.get("cache-control")).toBe("private, no-store");
    expect((await h(req({ cookie: "unrelated=1" }))).headers.get("cache-control")).toMatch(/^public/);
    expect((await h(req({ origin: "https://pemira.example.test" }, "POST"))).headers.get("cache-control")).toBe("private, no-store");
    const e = route(() => {
      throw new ApiError(404, "NOT_FOUND", "x");
    }, { cache: publicShort() });
    expect((await e(req())).headers.get("cache-control")).toBe("private, no-store");
  });
  test("a thrown error becomes the envelope; a malformed request id is replaced by a uuid", async () => {
    const h = route(() => {
      throw new DbUnavailableError("down", 2);
    });
    const orig = console.error;
    console.error = quiet;
    try {
      const r = await h(req({ "x-request-id": "bad id with spaces" }));
      expect(r.status).toBe(503);
      expect(r.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      console.error = orig;
    }
  });
  test("publicShort refuses silly values", () => {
    expect(() => publicShort(0)).toThrow();
    expect(() => publicShort(10, 10_000)).toThrow();
  });
});

describe("Origin allow-list", () => {
  const call = async (method: string, origin?: string) => {
    let ran = false;
    const h = route(() => ((ran = true), ok(1)));
    const r = await h(new Request("https://pemira.example.test/api/v1/x", { method, headers: origin === undefined ? {} : { origin } }));
    return { ran, status: r.status, code: ((await r.json()) as { code?: string }).code };
  };
  const refused = { ran: false, status: 403, code: "ORIGIN_NOT_ALLOWED" };

  test("a non-GET request runs only with an allowed Origin; the handler is not entered otherwise", async () => {
    for (const m of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(await call(m, "https://pemira.example.test")).toEqual({ ran: true, status: 200, code: undefined });
      for (const o of ["https://evil.example", "http://pemira.example.test", "https://pemira.example.test.evil.example", "https://pemira.example.test:8443", "null", undefined]) {
        expect(await call(m, o), `${m} ${o}`).toEqual(refused);
      }
    }
  });
  test("GET is not checked", async () => {
    expect((await call("GET", "https://evil.example")).status).toBe(200);
  });
  test("a preview deployment allows its own URLs; production does not add any", () => {
    const env = { APP_ORIGINS: ["https://pemira.example.test"], VERCEL_URL: "p-abc.vercel.app", VERCEL_BRANCH_URL: "p-git-x.vercel.app" };
    expect(allowedOrigins({ ...env, VERCEL_ENV: "preview" })).toEqual(["https://pemira.example.test", "https://p-abc.vercel.app", "https://p-git-x.vercel.app"]);
    expect(allowedOrigins({ ...env, VERCEL_ENV: "production" })).toEqual(["https://pemira.example.test"]);
  });
});

describe("bearerOnly", () => {
  const SECRET = "unit-test-only-bearer-secret-000000000";
  const call = async (secret: unknown, authorization?: string) => {
    let ran = false;
    const h = route(() => ((ran = true), ok(1)), { bearerOnly: () => secret as string });
    const r = await h(new Request("https://pemira.example.test/api/x", { method: "POST", headers: authorization === undefined ? {} : { authorization } }));
    return { ran, status: r.status };
  };
  test("route() compares the secret itself; no Origin is asked for", async () => {
    expect(await call(SECRET, `Bearer ${SECRET}`)).toEqual({ ran: true, status: 200 });
    for (const given of [undefined, "", SECRET, `Bearer ${SECRET}x`]) expect(await call(SECRET, given)).toEqual({ ran: false, status: 401 });
  });
  test("a getter without a real secret opens nothing", async () => {
    for (const secret of [undefined, null, "", "x".repeat(31), true, Promise.resolve(SECRET)]) {
      for (const given of [undefined, "Bearer ", `Bearer ${String(secret)}`, `Bearer ${SECRET}`]) expect(await call(secret, given)).toEqual({ ran: false, status: 401 });
    }
  });
});

describe("sameOriginPath", () => {
  test("accepts paths of this origin, normalised", () => {
    for (const p of ["/", "/dashboard", "/admin/dpt?page=2&q=a%20b", "/x#y", "/a//b", "/?next=https://evil.example"]) expect(sameOriginPath(p)).toBe(p);
    expect(sameOriginPath("/a/../b")).toBe("/b");
  });
  test("refuses everything that leaves the origin, also after a URL parser has rewritten it", () => {
    for (const p of ["", "dashboard", "https://evil.example/", "//evil.example", "///evil.example", "/\\evil.example", "\\\\evil.example", "/\t/evil.example", "/\n/evil.example", " /x", "/x y", "/.//evil.example", "/a/..//evil.example", "/%2e//evil.example", "javascript:alert(1)", "/x\r\nSet-Cookie: a=b", `/${"a".repeat(3000)}`]) {
      expect(sameOriginPath(p), JSON.stringify(p)).toBeNull();
    }
  });
});
