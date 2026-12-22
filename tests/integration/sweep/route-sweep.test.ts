/**
 * Route-registry sweep (plan "Vote secrecy"; part of every API step's gate from step 13 on).
 *
 * Calls every GET handler of the app, as anonymous and as every seeded role, against an election whose voting
 * is open (1) and one whose voting has ended but whose votes are not sealed (6), with every combination of
 * the seeded ids its dynamic segments take, with and without `?election_id=`. It fails if any response
 * contains a per-candidate count (tests/contract/lib/per-candidate.ts), if a handler answers 5xx, or if a
 * response is neither JSON nor declared in NON_JSON (./calls.ts). A dynamic segment the sweep has no seeded values
 * for fails the test: the step that adds the route adds its values there.
 * The handlers of the other methods are called once each to see that the `Origin` guard stands before them.
 */
import { beforeAll, describe, expect, test } from "vitest";
import { findPerCandidateCounts } from "../../contract/lib/per-candidate";
import { TARGET_SEED } from "../../contract/seed/target";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { callsFor, NON_JSON, SWEPT_CHECKINS } from "./calls";
import { discoverRoutes } from "./registry";
import { dispatch } from "../support/dispatch";
import { ROLES, signInAll, signInAs, type Credentials, type SweepRole } from "./sessions";

const { query } = await import("@/server/db");

const ELECTIONS = [TARGET_SEED.openElectionId, TARGET_SEED.endedUnsealedElectionId];
/** GET handlers that change the caller's session: called with a session of their own, not the sweep's. */
const CHANGES_SESSION = new Set(["/api/v1/auth/refresh"]);

/** Handlers of non-GET methods that run without an allowed `Origin`, with the reason. Every other one must refuse. */
const WITHOUT_ORIGIN: Record<string, string> = {
  "/api/preview/checks": "called by a script with a bearer secret, never by a page; looks at no cookie (step 18)",
  "/api/v1/{path}": "the catch-all of unknown paths: answers 404 whatever the origin (step 34)",
};

type GetHandler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

describe(`route-registry sweep on ${testDb().engine}`, () => {
  const routes = discoverRoutes();
  let credentials: Record<SweepRole, Credentials>;

  beforeAll(async () => {
    await loadTargetSeed();
    // Inside the grace period after its end: once that is over, the first results read seals the election.
    await query("UPDATE elections SET voting_end_at = now() - interval '30 minutes' WHERE id = $1", [TARGET_SEED.endedUnsealedElectionId]);
    for (const [id, c] of Object.entries(SWEPT_CHECKINS)) {
      const used = c.status === "USED" ? new Date() : null;
      await query(
        `INSERT INTO tps_checkins (id, election_id, tps_id, voter_id, status, source, expires_at, approved_at, used_at, ended_at)
         VALUES ($1, $2, $3, $4, $5::tps_checkin_status, 'VOTER_SCAN', now() + interval '1 day', $6, $6, $6)`,
        [id, c.election, c.station, c.voter, c.status, used],
      );
    }
    credentials = await signInAll();
  });

  test("the registry is discovered from src/app (and includes the ported /health and /api/v1)", () => {
    const templates = routes.map((r) => r.template);
    expect(templates).toContain("/health");
    expect(templates).toContain("/api/v1");
  });

  test("no GET handler returns a per-candidate count for an open or an ended-but-unsealed election, for any role", async () => {
    const findings: string[] = [];
    let calls = 0;
    let getHandlers = 0;
    for (const r of routes) {
      const mod = (await import(r.file)) as { GET?: GetHandler };
      if (!mod.GET) continue;
      getHandlers++;
      const as = CHANGES_SESSION.has(r.template) ? await signInAll() : credentials;
      for (const call of callsFor(r, ELECTIONS)) {
        for (const role of ROLES) {
          calls++;
          const res = await mod.GET(new Request(call.url, { headers: as[role] }), { params: Promise.resolve(call.params) });
          const where = `${role} GET ${call.url.replace("http://localhost", "")} (election ${call.election})`;
          if (res.status >= 500) findings.push(`${where}: status ${res.status}`);
          const type = res.headers.get("content-type") ?? "";
          if (!type.includes("json")) {
            if (!NON_JSON[r.template] && res.status !== 204 && res.status < 300) findings.push(`${where}: non-JSON ${type || "(none)"} not declared in NON_JSON`);
            continue;
          }
          const body = await res.json();
          for (const f of findPerCandidateCounts(body)) findings.push(`${where}: ${f.path} ${f.reason}`);
        }
      }
    }
    expect(findings).toEqual([]);
    expect((await query("SELECT id FROM elections WHERE sealed_at IS NOT NULL")).rows).toEqual([]);
    // The roles were really signed in, to the end: a sweep of 401s would prove nothing.
    for (const role of ROLES) {
      const me = await dispatch("http://localhost/api/v1/auth/me", { headers: credentials[role] });
      expect({ role, status: me.status }).toEqual({ role, status: role === "ANONYMOUS" ? 401 : 200 });
      if (me.ok) expect(await me.json()).toMatchObject({ role });
    }
    expect(getHandlers).toBeGreaterThanOrEqual(2);
    expect(calls).toBeGreaterThanOrEqual(getHandlers * ELECTIONS.length * 2 * ROLES.length);
  });

  test("every handler that may change state refuses a request without an allowed Origin, whoever is signed in", async () => {
    const exempt = new Set<string>();
    let handlers = 0;
    for (const r of routes) {
      const mod = (await import(r.file)) as Record<string, GetHandler | undefined>;
      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const h = mod[method];
        if (!h) continue;
        if (WITHOUT_ORIGIN[r.template]) {
          exempt.add(r.template);
          continue;
        }
        handlers++;
        const call = callsFor(r, ELECTIONS)[0];
        for (const origin of [undefined, "https://elsewhere.example"]) {
          const headers = new Headers(credentials.SUPER_ADMIN);
          headers.delete("origin");
          if (origin) headers.set("origin", origin);
          const res = await h(new Request(call.url, { method, headers }), { params: Promise.resolve(call.params) });
          expect({ method, route: r.template, origin, status: res.status, code: (await res.json()).code }).toEqual({ method, route: r.template, origin, status: 403, code: "ORIGIN_NOT_ALLOWED" });
        }
      }
    }
    expect([...exempt].sort()).toEqual(Object.keys(WITHOUT_ORIGIN).sort());
    expect(handlers).toBeGreaterThan(40);
  });

  test("the sweep would catch a leaking handler (self-test with a planted one)", async () => {
    const { ok, route } = await import("@/server/http");
    const leaky = route(() => ok({ items: [{ id: 4, number: 1, name: "Calon", photo_url: "x", stats: { total_votes: 2 } }] }));
    const res = await leaky(new Request("http://localhost/api/v1/elections/6/candidates", { headers: await signInAs("ADMIN") }));
    expect(findPerCandidateCounts(await res.json())).toHaveLength(1);
  });
});
