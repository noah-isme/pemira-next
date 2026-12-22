/**
 * Golden comparison of sign-in, `me` and logout (plan step 15) on the target seed over the cookie transport.
 * The contract runner plays the scenario's sign-in block and its logout block against the Route Handlers
 * in-process; the comparer checks them against the frozen Go goldens with the register active at step 15.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { compareSteps, firstDifference } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";

const ROOT = path.resolve(__dirname, "../../..");
const golden = (id: string) => JSON.parse(fs.readFileSync(path.join(ROOT, "tests/contract/golden/steps", `${id}.json`), "utf8")) as RecordedStep;
const index = (id: string) => STEPS.findIndex((s) => s.id === id);
const PLAYED = [
  ...STEPS.slice(index("auth.login.admin"), index("auth.me.bad-token") + 1),
  ...STEPS.slice(index("auth.logout.studentA"), index("auth.logout.anon") + 1),
];

describe(`sign-in, me and logout against the Go goldens on ${testDb().engine}, cookie transport`, () => {
  let recorded: RecordedStep[];
  const raw: string[] = [];
  const tokens: string[] = [];

  beforeAll(async () => {
    await loadTargetSeed();
    const res = await runScenario(PLAYED, {
      baseUrl: "http://localhost/api/v1",
      transport: new CookieTransport(),
      oracle: false,
      fetch: async (url, init) => {
        const r = await dispatch(url, init);
        raw.push(await r.clone().text());
        for (const c of r.headers.getSetCookie()) tokens.push(c.slice(c.indexOf("=") + 1).split(";")[0]);
        return r;
      },
    });
    expect(res.skipped).toEqual([]);
    recorded = res.steps;
  });

  test("every step equals its golden outside the register; no sign-in or `me` step is skipped", () => {
    const devs = activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), 15);
    const rep = compareSteps(PLAYED.map((s) => golden(s.id)), recorded, devs);
    expect(rep.diffs).toEqual([]);
    expect(PLAYED.filter((s) => s.route === "/auth/login")).toHaveLength(11);
    expect(PLAYED.filter((s) => s.id.startsWith("auth.me."))).toHaveLength(7);
    expect(rep.compared).toHaveLength(17);
    expect(rep.statusOnly.map((s) => s.deviation)).toEqual(["DEV-S2", "DEV-S2", "DEV-S2"]);
    expect(rep.skipped).toEqual([{ id: "auth.me.studentA.after-logout", deviation: "DEV-S4" }]);
  });

  test("the logout answers are Go's, bodies included; the token of a logged-out session is refused (DEV-S4)", () => {
    const of = (id: string) => recorded.find((s) => s.id === id)!;
    for (const id of ["auth.logout.studentA", "auth.logout.admin", "auth.logout.anon"]) expect(firstDifference(golden(id), of(id)), id).toBeNull();
    expect(of("auth.me.studentA.after-logout")).toMatchObject({ status: 401, body: { code: "SESSION_REVOKED" } });
  });

  test("a sign-in answers 900 seconds and no response body contains a token", () => {
    for (const s of recorded.filter((r) => r.route === "/auth/login" && r.status === 200)) expect(Object.entries(s.body as object).find(([k]) => k === "expires_in")).toEqual(["expires_in", 900]);
    const issued = tokens.filter(Boolean);
    expect(issued).toHaveLength(16); // eight sign-ins, two cookies each
    const all = raw.join("\n");
    for (const t of issued) expect(all).not.toContain(t);
    expect(all).not.toMatch(/eyJ[\w-]+\.|access_token|refresh_token/);
  });
});
