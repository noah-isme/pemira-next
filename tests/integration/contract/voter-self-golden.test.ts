/**
 * Golden comparison of voter self-service (plan step 21) on the target seed, on this engine.
 *
 * The contract runner plays the scenario's voter self-service steps against the Route Handlers in-process. Two
 * things that other steps port are stood in for here, writing what Go wrote in its recording:
 * - sign-in (step 15): a session row, the account's login counters and the access cookie;
 * - the online cast and the voter QR of student A (step 22): `voter_status` marked voted and a `voter_tps_qr`
 *   row. Go's cast left `election_voters.voted_at` null, so the recording's profile still says "not voted";
 *   step 22 writes that column and registers the difference it makes.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, compareSteps } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep, Step } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
// The origin of APP_ORIGINS in tests/integration/setup/db.ts: state-changing requests must send it.
const BASE = "http://127.0.0.1:3000/api/v1";
const STEP = 21;

const LOGINS = ["admin", "studentA", "lecturer", "staff"];
const CAST = "voting.online.cast.studentA";
const SELF_SERVICE = /^(voter\.(complete-profile|profile|participation-stats|election-status|change-password)|election\.me-)/;
const PLAYED = STEPS.filter((s) => (s.login && LOGINS.includes(s.login)) || SELF_SERVICE.test(s.id) || s.id === CAST);
const COMPARED = PLAYED.filter((s) => SELF_SERVICE.test(s.id));

const readGolden = (id: string) => JSON.parse(fs.readFileSync(path.join(GOLDEN, "steps", `${id}.json`), "utf8")) as RecordedStep;

async function standInFetch(url: string, init: RequestInit): Promise<Response> {
  const { query } = await import("@/server/db");
  const pathname = new URL(url).pathname;
  if (pathname === "/api/v1/auth/login") {
    const { username } = JSON.parse(String(init.body)) as { username: string };
    const { rows } = await query<{ id: number }>(
      "UPDATE user_accounts SET last_login_at = now(), login_count = login_count + 1 WHERE username = $1 RETURNING id",
      [username],
    );
    return new Response("{}", { headers: { "content-type": "application/json", "set-cookie": await sessionCookie(rows[0].id) } });
  }
  if (pathname === "/api/v1/voting/online/cast") {
    await query("UPDATE voter_status SET has_voted = true, voting_method = 'ONLINE', voted_at = now() WHERE election_id = 1 AND voter_id = 1");
    await query("INSERT INTO voter_tps_qr (voter_id, election_id, secret) VALUES (1, 1, repeat('x', 43))");
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }
  return dispatch(url, init);
}

describe(`voter self-service against the Go goldens on ${testDb().engine} (step ${STEP})`, () => {
  let recorded: RecordedStep[];
  let after: TableSnapshot[];

  beforeAll(async () => {
    await loadTargetSeed();
    // The one seeded difference these reads see: the target seed gives election 6's voters the voter-side
    // `election_voters.voted_at`, which the oracle seed left null. Put the roll in the recording's state.
    const { query } = await import("@/server/db");
    await query("UPDATE election_voters SET voted_at = NULL WHERE election_id = 6");
    const res = await runScenario(PLAYED, { baseUrl: BASE, transport: new CookieTransport(), oracle: false, fetch: standInFetch });
    expect(res.skipped).toEqual([]);
    recorded = res.steps.filter((r) => COMPARED.some((s: Step) => s.id === r.id));
    const c = await connect();
    try {
      after = normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  });

  test("every self-service step equals its golden outside the deviation register", () => {
    const devs = activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), STEP);
    const rep = compareSteps(COMPARED.map((s) => readGolden(s.id)), recorded, devs);
    expect(rep.diffs).toEqual([]);
    expect(rep.skipped).toEqual([]);
    expect(rep.compared.length).toBe(19);
  });

  test("the edited voter matches the Go recording on the columns common to both schemas", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, "snapshot.json"), "utf8")) as TableSnapshot[];
    const first = (snap: TableSnapshot[]): TableSnapshot => {
      const t = snap.find((x) => x.table === "voters")!;
      const rows = t.rows.filter((r) => (r as { id: number }).id === 1);
      return { ...t, rows, count: rows.length };
    };
    expect(first(golden).count).toBe(1);
    expect(compareSnapshots([first(golden)], [first(after)], [])).toEqual([]);
  });
});
