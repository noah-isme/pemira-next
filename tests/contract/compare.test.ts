import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compareSnapshots, compareSteps, firstDifference, oneSidedColumns } from "./lib/compare";
import { activeAt, deviationForStep, loadDeviations, parseDeviations } from "./lib/deviations";
import type { TableSnapshot } from "./lib/snapshot";
import type { RecordedStep } from "./lib/types";

const REGISTER = join(__dirname, "../../docs/parity/deviations.md");

const md = (rows: string) => `intro\n<!-- deviations:begin -->
| ID | Scope | Method | Target | Compare | From step | Summary |
|---|---|---|---|---|---|---|
${rows}
<!-- deviations:end -->\n`;

const rec = (id: string, route: string, status = 200, body: unknown = { data: 1 }, method = "GET"): RecordedStep => ({
  id,
  as: null,
  method,
  route,
  path: route,
  status,
  contentType: "application/json",
  envelope: "success{data}",
  body,
});

describe("deviation register parser", () => {
  it("parses the real register and every row is well-formed", () => {
    const devs = loadDeviations(REGISTER);
    expect(devs.length).toBeGreaterThan(20);
    for (const d of devs) expect(d.id).toMatch(/^(DEV|BIW)-/);
    // Every plan-derived deviation family of this revision is present (step 13 rewrite).
    const targets = devs.map((d) => `${d.method} ${d.target}`);
    for (const t of [
      "- vote_stats",
      "- vote_tokens",
      "- user_accounts.password_hash",
      "POST /auth/login",
      "POST /auth/register/student",
      "POST /auth/reset-password",
      "POST /auth/set-password",
      "GET /elections/{electionID}/candidates",
      "POST /admin/elections/{electionID}/voters/import",
      "POST /admin/elections/{electionID}/voters/{voterID}/blacklist",
      "DELETE /admin/elections/{electionID}/voters/{voterID}",
      "POST /admin/elections/{electionID}/actions/close-voting",
      "POST /tps/{tpsID}/checkins/{checkinID}/scan-candidate",
      "POST /voting/tps/ballots/cast-from-qr",
      "GET /admin/monitoring/live-count/{electionID}",
    ]) {
      expect(targets).toContain(t);
    }
    // Rows that govern scenario steps point at routes and steps that exist.
    const index = JSON.parse(readFileSync(join(__dirname, "golden/index.json"), "utf8")) as { steps: { id: string; method: string; route: string }[] };
    const broken = JSON.parse(readFileSync(join(__dirname, "golden/broken-in-go.json"), "utf8")) as { id: string }[];
    const stepIds = new Set([...index.steps.map((s) => s.id), ...broken.map((b) => b.id)]);
    for (const d of devs.filter((x) => x.scope === "step")) expect(stepIds.has(d.target), d.id).toBe(true);
  });

  it("rejects malformed rows", () => {
    expect(() => parseDeviations(md("| X1 | endpoint | GET | `/a/` | skip | 3 | trailing slash |"))).toThrow(/trailing slash/);
    expect(() => parseDeviations(md("| X1 | endpoint | FETCH | `/a` | skip | 3 | s |"))).toThrow(/bad method/);
    expect(() => parseDeviations(md("| X1 | endpoint | GET | `/a` | ignore | 3 | s |"))).toThrow(/Compare/);
    expect(() => parseDeviations(md("| X1 | endpoint | GET | `/a` | tally(a) | 3 | s |"))).toThrow(/tables only/);
    expect(() => parseDeviations(md("| X1 | endpoint | GET | `/a` | skip | 3 | s |\n| X1 | endpoint | GET | `/b` | skip | 3 | s |"))).toThrow(/duplicate/);
    expect(() => parseDeviations("no markers")).toThrow(/markers/);
  });

  it("minus(removed;changed): compares status and the rest of the body, and enforces the removal", () => {
    const devs = parseDeviations(md("| L | endpoint | POST | `/login` | minus(tok;ttl) | 15 | s |"));
    const g = [rec("l", "/login", 200, { tok: "<jwt>", ttl: 86400, user: { id: 1 } }, "POST")];
    const run = (body: unknown, status = 200) => compareSteps(g, [rec("l", "/login", status, body, "POST")], devs).diffs.map((d) => `${d.kind} ${d.detail}`);
    expect(run({ ttl: 900, user: { id: 1 } })).toEqual([]);
    expect(run({ ttl: 900, user: { id: 2 } })).toEqual(["body $.user.id: 1 != 2"]);
    expect(run({ ttl: 900, tok: "<jwt>", user: { id: 1 } })).toEqual(["body $.tok: must be absent in candidate"]);
    expect(run({ user: { id: 1 } })).toEqual(["body $.ttl: missing in candidate"]);
    expect(run({ ttl: 900, user: { id: 1 } }, 201)).toEqual(["status 200 != 201"]);
    expect(run({ ttl: 900, user: { id: 1 }, extra: 1 })).toHaveLength(2); // envelope and body
    expect(() => parseDeviations(md("| L | table | - | `t` | minus(a) | 15 | s |"))).toThrow(/endpoints and steps only/);
    // The real register compares sign-in this way: nothing about it is skipped.
    expect(loadDeviations(REGISTER).find((d) => d.target === "/auth/login")?.compare).toEqual({
      kind: "minus",
      removed: ["access_token", "refresh_token", "token_type"],
      changed: ["expires_in"],
    });
  });

  it("filters by plan step", () => {
    const devs = parseDeviations(md("| A | endpoint | GET | `/a` | skip | 12 | s |\n| B | endpoint | GET | `/b` | skip | 23 | s |"));
    expect(activeAt(devs, 12).map((d) => d.id)).toEqual(["A"]);
    expect(activeAt(devs).map((d) => d.id)).toEqual(["A", "B"]);
  });

  it("step scope wins over endpoint scope", () => {
    const devs = parseDeviations(md("| E | endpoint | GET | `/auth/me` | status | 1 | s |\n| S | step | - | `me.deactivated` | skip | 1 | s |"));
    expect(deviationForStep(devs, { id: "me.deactivated", method: "GET", route: "/auth/me" })?.id).toBe("S");
    expect(deviationForStep(devs, { id: "me.admin", method: "GET", route: "/auth/me" })?.id).toBe("E");
    expect(deviationForStep(devs, { id: "x", method: "POST", route: "/auth/me" })).toBeUndefined();
  });
});

describe("compareSteps skips exactly the registered deviations", () => {
  const devs = parseDeviations(
    md(
      [
        "| D1 | endpoint | POST | `/auth/reset-password` | skip | 13 | s |",
        "| D2 | step | - | `me.after-logout` | skip | 23 | s |",
        "| D3 | step | - | `broken.call` | status | 22 | s |",
        "| D4 | step | - | `go.500` | skip | 17 | s |",
        "| D5 | endpoint | GET | `/never/used` | skip | 1 | s |",
      ].join("\n"),
    ),
  );

  it("equal recordings: no diffs, deviations reported", () => {
    const g = [rec("a", "/a"), rec("reset", "/auth/reset-password", 200, {}, "POST"), rec("me.after-logout", "/auth/me")];
    const r = compareSteps(g, structuredClone(g), devs);
    expect(r.diffs).toEqual([]);
    expect(r.skipped.map((s) => s.id)).toEqual(["reset", "me.after-logout"]);
    expect(r.compared).toEqual(["a"]);
    expect(r.unusedDeviations).toEqual(["D3", "D4", "D5"]);
  });

  it("a difference on a registered endpoint is ignored, the same difference elsewhere is not", () => {
    const g = [rec("reset", "/auth/reset-password", 200, { data: "ok" }, "POST"), rec("other", "/auth/login", 200, { data: "ok" }, "POST")];
    const c = [rec("reset", "/auth/reset-password", 400, { code: "X" }, "POST"), rec("other", "/auth/login", 400, { code: "X" }, "POST")];
    const r = compareSteps(g, c, devs);
    expect(r.diffs.map((d) => `${d.id}:${d.kind}`)).toEqual(["other:status", "other:body"]);
  });

  it("an endpoint deviation does not leak to another method on the same path", () => {
    const g = [rec("get-reset", "/auth/reset-password", 200, { data: 1 }, "GET")];
    const c = [rec("get-reset", "/auth/reset-password", 200, { data: 2 }, "GET")];
    expect(compareSteps(g, c, devs).diffs).toHaveLength(1);
  });

  it("status-only rows still compare the status", () => {
    const g = [rec("broken.call", "/x", 404, { text: "404 page not found" })];
    expect(compareSteps(g, [rec("broken.call", "/x", 404, { code: "NOT_FOUND" })], devs).diffs).toEqual([]);
    expect(compareSteps(g, [rec("broken.call", "/x", 405, { code: "NOT_FOUND" })], devs).diffs[0].kind).toBe("status");
  });

  it("a candidate step without golden is a diff unless it is registered (broken in Go)", () => {
    const r = compareSteps([], [rec("go.500", "/y", 422), rec("new.step", "/z")], devs);
    expect(r.diffs.map((d) => d.id)).toEqual(["new.step"]);
  });

  it("a golden step missing from the candidate is a diff", () => {
    expect(compareSteps([rec("a", "/a")], [], devs).diffs[0].kind).toBe("missing-in-candidate");
  });

  it("deviations inactive at the given step are compared", () => {
    const g = [rec("me.after-logout", "/auth/me", 200)];
    const c = [rec("me.after-logout", "/auth/me", 401)];
    expect(compareSteps(g, c, activeAt(devs, 22)).diffs).toHaveLength(1);
    expect(compareSteps(g, c, activeAt(devs, 23)).diffs).toHaveLength(0);
  });
});

describe("compareSnapshots", () => {
  const devs = parseDeviations(
    md(
      [
        "| T1 | table | - | `user_sessions.refresh_token_hash` | skip | 12 | s |",
        "| T2 | table | - | `votes` | tally(candidate_id,channel) | 24 | s |",
        "| T3 | table | - | `vote_stats` | skip | 24 | s |",
      ].join("\n"),
    ),
  );
  const snap = (table: string, rows: unknown[]): TableSnapshot => ({ table, schema: "public", count: rows.length, rows });

  it("drops a registered column, compares the rest", () => {
    const g = [snap("user_sessions", [{ id: 1, refresh_token_hash: "<bcrypt>", user_id: 3 }])];
    const c = [snap("user_sessions", [{ id: 1, refresh_token_hash: "<hex:64>", user_id: 3 }])];
    expect(compareSnapshots(g, c, devs)).toEqual([]);
    const c2 = [snap("user_sessions", [{ id: 1, refresh_token_hash: "<hex:64>", user_id: 4 }])];
    expect(compareSnapshots(g, c2, devs)).toHaveLength(1);
  });

  it("tally mode ignores row order and other columns but not counts", () => {
    const g = [snap("votes", [{ candidate_id: 1, channel: "ONLINE", token_hash: "a" }, { candidate_id: 2, channel: "ONLINE", token_hash: "b" }])];
    const c = [snap("votes", [{ candidate_id: 2, channel: "ONLINE", token_hash: "x" }, { candidate_id: 1, channel: "ONLINE", token_hash: "y" }])];
    expect(compareSnapshots(g, c, devs)).toEqual([]);
    const c2 = [snap("votes", [{ candidate_id: 1, channel: "ONLINE" }, { candidate_id: 1, channel: "ONLINE" }])];
    expect(compareSnapshots(g, c2, devs)).toHaveLength(1);
  });

  it("compares only the columns common to both schemas (golden rows without a column list, candidate with one)", () => {
    const g = [snap("tps_qr", [{ id: 1, tps_id: 1, qr_token: "<b64>", is_active: true }])];
    const c = [{ ...snap("tps_qr", [{ id: 1, tps_id: 1, secret: "<b64>", is_active: true }]), columns: ["id", "tps_id", "secret", "is_active"] }];
    expect(compareSnapshots(g, c, devs)).toEqual([]);
    expect(oneSidedColumns(g[0], c[0])).toEqual(["qr_token", "secret"]);
    const c2 = [{ ...snap("tps_qr", [{ id: 1, tps_id: 2, secret: "<b64>", is_active: true }]), columns: ["id", "tps_id", "secret", "is_active"] }];
    expect(compareSnapshots(g, c2, devs).map((d) => d.detail)).toEqual(["$.tps_qr[0].tps_id: 1 != 2"]);
  });

  it("an empty candidate table with a column list still limits the comparison to common columns", () => {
    const g = [snap("branding_files", [])];
    const c = [{ ...snap("branding_files", []), columns: ["id", "storage_path"] }];
    expect(compareSnapshots(g, c, devs)).toEqual([]);
  });

  it("a golden table the target schema does not have is a diff unless registered", () => {
    const g = [snap("vote_tokens", [{ id: 1 }])];
    const c: TableSnapshot[] = [{ table: "vote_tokens", schema: null, count: null, rows: [] }];
    expect(compareSnapshots(g, c, devs).map((d) => d.detail)).toEqual([expect.stringMatching(/does not exist in the candidate schema/)]);
  });

  it("skipped tables are not compared, others are", () => {
    const g = [snap("vote_stats", [{ total_votes: 1 }]), snap("tps", [{ id: 1, name: "A" }])];
    const c = [snap("vote_stats", []), snap("tps", [{ id: 1, name: "B" }])];
    expect(compareSnapshots(g, c, devs).map((d) => d.id)).toEqual(["table:tps"]);
  });
});

describe("firstDifference", () => {
  it("reports the path of the first difference", () => {
    expect(firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe("$.a[1].b: 2 != 3");
    expect(firstDifference({ a: 1 }, { a: 1, b: 2 })).toBe("$.b: missing in golden");
    expect(firstDifference([1], [1, 2])).toBe("$: length 1 != 2");
    expect(firstDifference({ x: null }, { x: null })).toBeNull();
  });
});
