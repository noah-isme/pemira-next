// @vitest-environment node
/** The ported routes of step 13: GET /health and GET /api/v1 (pemira-api/cmd/api/main.go:176,188). */
import { describe, expect, test } from "vitest";
import * as health from "@/app/health/route";
import * as root from "@/app/api/v1/route";
import * as unknown from "@/app/api/v1/[...path]/route";

describe("GET /health", () => {
  test("answers Go's body, private and uncached, and is rendered per request", async () => {
    const r = await health.GET(new Request("http://localhost/health"));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(r.headers.get("cache-control")).toBe("private, no-store");
    expect(await r.json()).toEqual({ data: { status: "ok" } });
    expect(health.dynamic).toBe("force-dynamic");
  });
});

describe("GET /api/v1", () => {
  test("answers Go's body with the public caching policy", async () => {
    const r = await root.GET(new Request("http://localhost/api/v1"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ data: { message: "PEMIRA API v1" } });
    expect(r.headers.get("cache-control")).toBe("public, s-maxage=60, stale-while-revalidate=300");
    expect(r.headers.get("x-request-id")).toBeTruthy();
  });
  test("a request with credentials still gets private, no-store", async () => {
    const r = await root.GET(new Request("http://localhost/api/v1", { headers: { authorization: "Bearer x" } }));
    expect(r.headers.get("cache-control")).toBe("private, no-store");
  });
});

describe("an unknown /api/v1 path (plan step 34)", () => {
  test.each(["GET", "POST", "PUT", "PATCH", "DELETE"] as const)("%s answers the standard not-found envelope, uncached, whatever its origin", async (method) => {
    for (const headers of [{}, { origin: "https://elsewhere.example" }] as Record<string, string>[]) {
      const r = unknown[method](new Request("http://localhost:3000/api/v1/elections/1/qr-codes", { method, headers }));
      expect(r.status).toBe(404);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(r.headers.get("cache-control")).toBe("private, no-store");
      expect(r.headers.get("x-request-id")).toBeTruthy();
      expect(await r.json()).toEqual({ code: "NOT_FOUND", message: "Tidak ditemukan." });
    }
  });
});
