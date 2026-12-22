/**
 * Golden comparison of the public reads (plan step 20) on the target seed, on this engine (PGlite locally,
 * PGlite and Docker in CI).
 *
 * The contract runner (tests/contract/lib/runner.ts, same normalisation as the Go recording) plays the
 * scenario's opening block of anonymous public reads (every step before the first sign-in) against the Route
 * Handlers in-process, and the comparer (tests/contract/lib/compare.ts) checks each against its frozen golden
 * with the deviation register active at step 20. Steps on routes that step 20 does not port (the candidate QR
 * list, DEV-C3) are left out and listed.
 *
 * The public candidate endpoints are skipped whole by DEV-C1/C2 (no per-candidate numbers before sealing);
 * their own check here compares them with the golden minus exactly the removed fields (`stats`, `qr_code`).
 *
 * Table snapshots: the reads write nothing when no transition is due (Go's fixtures sit mid-phase, so Go wrote
 * nothing either), and the seeded elections match the Go recording on the columns common to both schemas.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, compareSteps, firstDifference } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { BearerTransport } from "../../contract/lib/transport";
import type { RecordedStep, Step } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch, resolveRoute } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
const BASE = "http://localhost/api/v1";
const STEP = 20;

/** The scenario's opening block: anonymous reads before the first sign-in. */
const OPENING = STEPS.slice(0, STEPS.findIndex((s) => s.login));
const routeTemplate = (s: Step) => `/api/v1${s.route}`;
const ported = (s: Step) => resolveRoute(routeTemplate(s).replace(/\{\w+\}/g, "1"))?.route.template === routeTemplate(s);
const PUBLIC_STEPS = OPENING.filter(ported);
const NOT_PORTED_HERE = OPENING.filter((s) => !ported(s)).map((s) => s.id);

const readGolden = (id: string) => JSON.parse(fs.readFileSync(path.join(GOLDEN, "steps", `${id}.json`), "utf8")) as RecordedStep;

/** Remove the keys step 20 drops on purpose (DEV-C1/C2: `stats`; C5: `qr_code`) from a golden body. */
function withoutRemovedFields(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutRemovedFields);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([k]) => k !== "stats" && k !== "qr_code")
      .map(([k, x]) => [k, withoutRemovedFields(x)]),
  );
}

describe(`public reads against the Go goldens on ${testDb().engine} (step ${STEP})`, () => {
  let recorded: RecordedStep[];
  let before: TableSnapshot[];
  let after: TableSnapshot[];

  async function snapshot(): Promise<TableSnapshot[]> {
    const c = await connect();
    try {
      return normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  }

  beforeAll(async () => {
    await loadTargetSeed();
    before = await snapshot();
    const res = await runScenario(PUBLIC_STEPS, { baseUrl: BASE, transport: new BearerTransport(), oracle: false, fetch: dispatch });
    expect(res.skipped).toEqual([]);
    recorded = res.steps;
    after = await snapshot();
  });

  test("the opening block is covered: every public read of step 20 is recorded; only unported routes are left out", () => {
    expect(PUBLIC_STEPS.length).toBeGreaterThanOrEqual(25);
    expect(NOT_PORTED_HERE).toEqual(["candidates.public.qr-codes.e1.before"]);
  });

  test("every recorded step equals its golden outside the deviation register", () => {
    const devs = activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), STEP);
    const golden = PUBLIC_STEPS.map((s) => readGolden(s.id));
    const rep = compareSteps(golden, recorded, devs);
    expect(rep.diffs).toEqual([]);
    expect(rep.compared.length).toBeGreaterThanOrEqual(19);
    // Exactly the candidate endpoints are skipped, by their secrecy rows.
    expect([...new Set(rep.skipped.map((s) => s.deviation))].sort()).toEqual(["DEV-C1", "DEV-C2"]);
  });

  test("public candidates equal the golden minus `stats` and `qr_code`, and carry no per-candidate number", () => {
    const candidateSteps = recorded.filter((s) => s.id.startsWith("candidates.public."));
    expect(candidateSteps.length).toBe(5);
    for (const c of candidateSteps) {
      const g = readGolden(c.id);
      expect({ id: c.id, status: c.status, envelope: c.envelope, contentType: c.contentType }).toEqual({
        id: g.id,
        status: g.status,
        envelope: g.envelope,
        contentType: g.contentType,
      });
      expect(firstDifference(withoutRemovedFields(g.body), c.body), c.id).toBeNull();
      expect(JSON.stringify(c.body)).not.toMatch(/"stats"|total_votes|percentage|qr_code/);
    }
  });

  test("the reads wrote nothing (no lazy transition is due on the seed, as in the Go recording)", () => {
    expect(compareSnapshots(before, after, [])).toEqual([]);
  });

  test("the seeded elections match the Go recording on the columns common to both schemas", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, "snapshot.json"), "utf8")) as TableSnapshot[];
    const seededOnly = (t: TableSnapshot): TableSnapshot => {
      const rows = t.rows.filter((r) => typeof (r as { id: unknown }).id === "number");
      return { ...t, rows, count: rows.length };
    };
    const g = seededOnly(golden.find((t) => t.table === "elections")!);
    const c = seededOnly(after.find((t) => t.table === "elections")!);
    expect(g.count).toBe(8);
    expect(compareSnapshots([g], [c], [])).toEqual([]);
  });
});
