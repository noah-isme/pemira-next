/**
 * Static checks of the scenario and the seed (no database, no server needed).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDeviations } from "./lib/deviations";
import { buildPath } from "./lib/runner";
import { BearerTransport, CookieTransport, parseSetCookies, transportFromEnv } from "./lib/transport";
import { NOT_COVERED, STEPS } from "./scenario/steps";
import { DAY_MS, FIXTURE_ELECTIONS, MIN_BOUNDARY_DISTANCE_MS, PHASE_KEYS, minBoundaryDistance, phaseAt } from "./seed/fixtures";
import { buildSeedSql } from "./seed/seed";

const ROOT = join(__dirname, "../..");
const MATRIX = readFileSync(join(ROOT, "docs/parity/endpoint-matrix.md"), "utf8");

/** Go route table rows of the matrix: method, route (no trailing slash), label. */
function matrixRoutes() {
  const rows: { method: string; route: string; label: string }[] = [];
  for (const line of MATRIX.split("\n")) {
    const m = line.match(/^\| (\d+) \| (\w+) \| `([^`]+)` \| [^|]+\| [^|]+\| [^|]+\| (used|alias|unused) \|/);
    if (!m) continue;
    const route = m[3].length > 1 ? m[3].replace(/\/$/, "") : m[3];
    rows.push({ method: m[2], route, label: m[4] });
  }
  return rows;
}

describe("scenario coverage of the endpoint matrix", () => {
  const routes = matrixRoutes();

  it("reads the matrix route table", () => {
    expect(routes.length).toBe(162);
    expect(routes.filter((r) => r.label === "used").length).toBe(97);
  });

  it("covers every route marked used", () => {
    const covered = new Set(STEPS.map((s) => `${s.method} ${s.route}`));
    const missing = routes.filter((r) => r.label === "used" && !covered.has(`${r.method} ${r.route}`));
    expect(missing).toEqual([]);
  });

  it("every step targets a Go route or a matrix 'broken call'", () => {
    const known = new Set(routes.map((r) => `${r.method} ${r.route}`));
    const broken = [
      "POST /admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/approve",
      "POST /admin/elections/{electionID}/tps/{tpsID}/checkins/{checkinID}/reject",
      "GET /admin/voters/{voterID}",
    ];
    for (const s of STEPS) expect(known.has(`${s.method} ${s.route}`) || broken.includes(`${s.method} ${s.route}`), s.id).toBe(true);
  });

  it("not-covered list names no used route", () => {
    const used = new Set(routes.filter((r) => r.label === "used").map((r) => `${r.method} ${r.route}`));
    for (const n of NOT_COVERED) expect(used.has(`${n.method} ${n.route}`), n.route).toBe(false);
  });

  it("never calls the stubs whose output must not be golden", () => {
    const stubs = ["GET /voting/receipt", "GET /voting/tps/status"];
    for (const s of STEPS) expect(stubs).not.toContain(`${s.method} ${s.route}`);
  });

  it("step ids are unique and every step-scope deviation names a real step", () => {
    const ids = STEPS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const d of loadDeviations(join(ROOT, "docs/parity/deviations.md"))) {
      if (d.scope === "step") expect(ids, d.id).toContain(d.target);
      if (d.scope === "endpoint") expect(d.target.startsWith("/"), d.id).toBe(true);
    }
  });

  it("routes are written without trailing slash (the frontend never sends one)", () => {
    for (const s of STEPS) expect(s.route === "/" || !s.route.endsWith("/"), s.id).toBe(true);
  });

  it("buildPath fills params from vars and encodes query", () => {
    const step = STEPS.find((s) => s.id === "admin.tps.get")!;
    expect(buildPath(step, { tps: 1003 })).toBe("/admin/tps/1003?election_id=1");
    expect(() => buildPath(step, {})).toThrow(/no value/);
  });
});

describe("seed clock handling", () => {
  it("has one fixture election per phase plus before/after-all", () => {
    const idx = FIXTURE_ELECTIONS.map((e) => e.phaseIndex).sort((a, b) => a - b);
    expect(idx).toEqual([-1, 0, 1, 2, 3, 4, 5, 6]);
    expect(PHASE_KEYS.length).toBe(6);
  });

  it("parks the seeding moment >= 1 day (in fact 5 days) from every phase boundary", () => {
    for (const iso of ["2026-12-20T00:00:00Z", "2026-12-20T12:34:56Z", "2027-02-28T23:59:59Z", "2026-06-30T17:00:00Z"]) {
      const at = new Date(iso);
      expect(minBoundaryDistance(at)).toBe(MIN_BOUNDARY_DISTANCE_MS);
      expect(MIN_BOUNDARY_DISTANCE_MS).toBeGreaterThanOrEqual(DAY_MS);
    }
  });

  it("each fixture sits in its target phase for the whole run window (seed + 24h)", () => {
    const seeded = new Date("2026-12-20T15:00:00Z");
    for (const e of FIXTURE_ELECTIONS) {
      for (const offset of [0, 3_600_000, DAY_MS - 1]) {
        const p = phaseAt(seeded, e, new Date(seeded.getTime() + offset));
        expect(p, e.code).toBe(e.phaseIndex >= 0 && e.phaseIndex < 6 ? PHASE_KEYS[e.phaseIndex] : null);
      }
    }
  });

  it("stored statuses match the phase, so no lazy transition is due", () => {
    const byId = Object.fromEntries(FIXTURE_ELECTIONS.map((e) => [e.id, e.status]));
    expect(byId).toMatchObject({ 1: "VOTING_OPEN", 2: "REGISTRATION", 6: "RECAP", 7: "DRAFT", 8: "ARCHIVED" });
    // Go auto-opens only inside the voting window and auto-closes only VOTING_OPEN past the end.
    for (const e of FIXTURE_ELECTIONS) {
      if (e.phaseIndex === 4) expect(e.status).toBe("VOTING_OPEN");
      else expect(e.status).not.toBe("VOTING_OPEN");
    }
  });

  it("seed SQL depends on the seeding moment only through dates", () => {
    const a = buildSeedSql(new Date("2026-12-20T01:00:00Z"));
    const b = buildSeedSql(new Date("2026-12-20T19:00:00Z"));
    const strip = (s: string) => s.replace(/'[0-9T:.\-Z]+'(::timestamptz)?/g, "'<date>'").replace(/seeded_at=\S+/, "");
    expect(strip(a)).toBe(strip(b));
    expect(a).not.toMatch(/now\(\)/);
  });

  it("contains no real-looking identities", () => {
    const sql = buildSeedSql(new Date());
    for (const m of sql.matchAll(/'(\d{10})'/g)) expect(m[1]).toMatch(/^(2000000|9000000|8000000)\d{3}$/);
    for (const m of sql.matchAll(/[\w.]+@[\w.]+/g)) expect(m[0]).toMatch(/@example\.test$/);
  });
});

describe("auth transports", () => {
  it("bearer: captures from data envelope or bare body and sets Authorization", () => {
    const t = new BearerTransport();
    const s = t.capture("a", { headers: new Headers(), body: { data: { access_token: "tok", refresh_token: "ref" } } })!;
    expect(s).toMatchObject({ bearer: "tok", refresh: "ref" });
    expect(t.capture("b", { headers: new Headers(), body: { access_token: "tok2" } })?.bearer).toBe("tok2");
    expect(t.capture("c", { headers: new Headers(), body: { code: "X" } })).toBeNull();
    const h = new Headers();
    t.apply(s, h);
    expect(h.get("Authorization")).toBe("Bearer tok");
  });

  it("cookie: captures Set-Cookie, sends Cookie and a same-origin Origin on writes", () => {
    const t = new CookieTransport();
    const headers = new Headers();
    headers.append("Set-Cookie", "pemira_access=abc; Path=/; HttpOnly; Secure; SameSite=Lax");
    headers.append("Set-Cookie", "pemira_refresh=def; Path=/api/v1/auth; HttpOnly");
    const s = t.capture("a", { headers, body: { data: { expires_at: "x" } } })!;
    const h = new Headers();
    t.apply(s, h, "POST", "http://127.0.0.1:3000/api/v1");
    expect(h.get("Cookie")).toBe("pemira_access=abc; pemira_refresh=def");
    expect(h.get("Origin")).toBe("http://127.0.0.1:3000");
    expect(h.get("Authorization")).toBeNull();
    const g = new Headers();
    t.apply(s, g, "GET", "http://127.0.0.1:3000/api/v1");
    expect(g.get("Origin")).toBeNull();
  });

  it("cookie jar drops cleared cookies", () => {
    expect([...parseSetCookies(["a=1", "b=2; Max-Age=0", "c=; Path=/"])]).toEqual([["a", "1"]]);
  });

  it("selects the transport from env", () => {
    expect(transportFromEnv({}).name).toBe("cookie");
    expect(transportFromEnv({ CONTRACT_ORACLE: "go" }).name).toBe("bearer");
    expect(transportFromEnv({ CONTRACT_AUTH_TRANSPORT: "cookie" }).name).toBe("cookie");
    expect(() => transportFromEnv({ CONTRACT_AUTH_TRANSPORT: "basic" })).toThrow();
  });
});
