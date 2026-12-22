/**
 * Golden comparison of the admin election, settings and branding endpoints (plan step 24) on the target seed, on
 * this engine: the scenario's steps of those routes are played against the Route Handlers in-process and compared
 * with the deviation register active at step 24. Where a row compares the status only because of a removed or
 * corrected nested field, the bodies are compared here minus exactly those fields.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, compareSteps, firstDifference } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { startStorageStub } from "../support/storage-stub";

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
const BASE = "http://localhost/api/v1";
const STEP = 24;

const LOGINS = ["admin", "studentC", "operator"];
const OWN = /^admin\.(elections|settings|branding)\./;
const PLAYED = STEPS.filter((s) => (s.login && LOGINS.includes(s.login)) || (OWN.test(s.id) && !s.id.endsWith(".deactivated")));
const COMPARED = PLAYED.filter((s) => OWN.test(s.id));


/**
 * `<id:N>` placeholders are numbered over a whole recording; the Go recording also created rows in steps not
 * played here. Renumber them in order of first appearance.
 */
function renumbered(steps: RecordedStep[]): RecordedStep[] {
  const ids = new Map<string, string>();
  return JSON.parse(
    JSON.stringify(steps).replace(/<id:\d+>/g, (m) => {
      if (!ids.has(m)) ids.set(m, `<id:${ids.size + 1}>`);
      return ids.get(m)!;
    }),
  ) as RecordedStep[];
}

/** Drop the removed ballot-QR keys (DEV-M4..M8) and the status of the general info (DEV-M10). */
function comparable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(comparable);
  if (!v || typeof v !== "object") return v;
  const general = "voting_window" in v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([k]) => k !== "tps_require_ballot_qr" && k !== "require_ballot_qr" && !(general && k === "status"))
      .map(([k, x]) => [k, comparable(x)]),
  );
}

describe(`admin elections against the Go goldens on ${testDb().engine} (step ${STEP})`, () => {
  let stub: Awaited<ReturnType<typeof startStorageStub>>;
  let recorded: RecordedStep[];
  let goldens: RecordedStep[];
  let after: TableSnapshot[];

  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
    const res = await runScenario(PLAYED, { baseUrl: BASE, transport: new CookieTransport(), oracle: false, fetch: dispatch });
    expect(res.skipped).toEqual([]);
    recorded = renumbered(res.steps.filter((r) => COMPARED.some((s) => s.id === r.id)));
    const files = COMPARED.map((s) => path.join(GOLDEN, "steps", `${s.id}.json`)).filter((f) => fs.existsSync(f));
    goldens = renumbered(files.map((f) => JSON.parse(fs.readFileSync(f, "utf8")) as RecordedStep));
    const c = await connect();
    try {
      after = normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  });
  afterAll(() => stub?.stop());

  test("every admin election, settings and branding step equals its golden outside the register", () => {
    const devs = activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), STEP);
    const rep = compareSteps(goldens, recorded, devs);
    expect(rep.diffs).toEqual([]);
    expect(rep.compared.length).toBe(23);
  });

  test("status-only steps equal their golden minus the ballot-QR setting and the corrected status", () => {
    for (const id of [
      "admin.elections.list",
      "admin.elections.patch.scratch",
      "admin.elections.phases.put.scratch2",
      "admin.elections.settings.e1",
      "admin.elections.settings.mode.e1",
      "admin.elections.settings.mode.put.e1-open",
      "admin.elections.settings.mode.put.scratch2",
      "admin.elections.settings.scratch2",
      "admin.elections.open.scratch",
      "admin.elections.open.already-open",
      "admin.elections.open.outside-window",
    ]) {
      const got = recorded.find((r) => r.id === id)!;
      expect(firstDifference(comparable(goldens.find((g) => g.id === id)!.body), comparable(got.body)), id).toBeNull();
    }
    expect((recorded.find((r) => r.id === "admin.elections.get.e1")!.body as { status: string }).status).toBe("VOTING_OPEN");
    // An archived election is a sealed one now (DEV-M2, DEV-M16).
    expect(recorded.find((r) => r.id === "admin.elections.open.archived")).toMatchObject({ status: 409, body: { code: "ELECTION_SEALED" } });
  });

  test("elections, settings and branding rows match the Go recording on common columns", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, "snapshot.json"), "utf8")) as TableSnapshot[];
    const pick = (snap: TableSnapshot[], table: string, keep: (r: Record<string, unknown>) => boolean): TableSnapshot => {
      const t = snap.find((x) => x.table === table)!;
      const rows = t.rows.filter((r) => keep(r as Record<string, unknown>));
      return { ...t, rows, count: rows.length };
    };
    const same = (table: string, keep: (r: Record<string, unknown>) => boolean, count: number) => {
      expect(pick(after, table, keep).count, table).toBe(count);
      expect(compareSnapshots([pick(golden, table, keep)], [pick(after, table, keep)], [])).toEqual([]);
    };
    same("elections", () => true, 10);
    same("app_settings", () => true, 2);
    same("branding_settings", () => true, 2);
  });
});
