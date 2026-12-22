/**
 * Golden comparison of admin stations, operators, users and monitoring (plan step 27) on the target seed.
 *
 * The contract runner plays the scenario's `admin.tps.*`, `admin.users.*` and `admin.monitoring.*` steps against
 * the Route Handlers in-process, signing in through the real sign-in route. Steps whose answer differs on
 * purpose are listed with their deviation. The check-in the scenario makes through the operator panel
 * (step 31) is inserted directly, so the allocation answer can be compared whole.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, firstDifference } from "../../contract/lib/compare";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
const BASE = "http://localhost/api/v1";

const LOGINS = new Set(["admin", "operator", "studentC", "panitia"]);
const own = (id: string) => /^admin\.(tps|users|monitoring)\./.test(id);
const PLAYED = STEPS.filter((s) => (s.login && LOGINS.has(s.login)) || own(s.id));
const COMPARED = PLAYED.filter((s) => own(s.id));

/** Answers that differ on purpose: pinned to Next's status, not compared to the golden. */
const DIFFERS: Record<string, { deviation: string; status: number }> = {
  "admin.users.list": { deviation: "DEV-A3", status: 200 },
  "admin.tps.create.duplicate-code": { deviation: "BIW-4", status: 409 },
  "admin.tps.update": { deviation: "DEV-O8", status: 200 },
  "admin.tps.qr.rotate": { deviation: "DEV-O4", status: 200 },
  "admin.tps.qr.get.after-rotate": { deviation: "DEV-O3", status: 200 },
  "admin.tps.qr.get.seeded": { deviation: "DEV-O3", status: 200 },
  "admin.tps.qr.print": { deviation: "DEV-O5", status: 200 },
  "admin.tps.activity.tps1": { deviation: "DEV-O9", status: 200 },
  "admin.tps.delete": { deviation: "DEV-O6", status: 409 },
  "admin.tps.delete.again": { deviation: "DEV-O6", status: 409 },
  "admin.tps.list.e1.after": { deviation: "DEV-O2", status: 200 },
  "admin.monitoring.live-count.e1": { deviation: "DEV-O1", status: 200 },
  "admin.monitoring.live-count.e1.final": { deviation: "DEV-O1", status: 200 },
};

/** Generated ids are numbered in order of appearance, and the golden's run registered accounts first: drop the number. */
const unnumbered = <T>(v: T): T => JSON.parse(JSON.stringify(v).replace(/<id:\d+>/g, "<id>")) as T;
const readGolden = (id: string): RecordedStep | null => {
  const file = path.join(GOLDEN, "steps", `${id}.json`);
  return fs.existsSync(file) ? unnumbered(JSON.parse(fs.readFileSync(file, "utf8")) as RecordedStep) : null;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- normalized bodies are picked apart
type Json = any;
const withoutCandidateVotes = (body: Json) => {
  const data = { ...body.data };
  delete data.candidate_votes;
  delete data.results_state;
  return { data };
};

describe(`admin stations, users and monitoring against the Go goldens on ${testDb().engine} (step 27)`, () => {
  let recorded: RecordedStep[];
  let after: TableSnapshot[];
  const got = (id: string) => recorded.find((r) => r.id === id)!;

  beforeAll(async () => {
    await loadTargetSeed();
    const c = await connect();
    try {
      await c.query(
        `INSERT INTO tps_checkins (election_id, tps_id, voter_id, status, source, approved_at, expires_at)
         VALUES (1, 1, 7, 'APPROVED', 'OPERATOR_MANUAL', now(), now() + interval '15 minutes')`,
      );
      const res = await runScenario(PLAYED, { baseUrl: BASE, transport: new CookieTransport(), oracle: false, fetch: dispatch });
      expect(res.skipped).toEqual([]);
      recorded = unnumbered(res.steps.filter((r) => COMPARED.some((s) => s.id === r.id)));
      after = normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  });

  test("every step equals its golden, except the listed deviations", () => {
    expect(recorded.length).toBe(COMPARED.length);
    expect(recorded.length).toBeGreaterThanOrEqual(40);
    const diffs: string[] = [];
    for (const c of recorded) {
      const dev = DIFFERS[c.id];
      if (dev) {
        if (c.status !== dev.status) diffs.push(`${c.id} (${dev.deviation}): status ${c.status}`);
        continue;
      }
      const g = readGolden(c.id)!;
      const e6 = c.id === "admin.monitoring.live-count.e6";
      if (c.status !== g.status) diffs.push(`${c.id}: status ${g.status} != ${c.status}`);
      if (c.contentType !== g.contentType) diffs.push(`${c.id}: content type ${g.contentType} != ${c.contentType}`);
      if (c.envelope !== g.envelope) diffs.push(`${c.id}: envelope ${g.envelope} != ${c.envelope}`);
      const d = e6 ? firstDifference(withoutCandidateVotes(g.body), withoutCandidateVotes(c.body)) : firstDifference(g.body, c.body);
      if (d) diffs.push(`${c.id}: ${d}`);
    }
    expect(diffs).toEqual([]);
  });

  test("the skipped answers agree with the golden wherever the deviation allows", () => {
    // Lists: the seeded rows, field for field (DEV-O2: compared here, the register skips the endpoint).
    expect(firstDifference(readGolden("admin.tps.list.e1")!.body, got("admin.tps.list.e1").body)).toBeNull();
    const strip = (items: Json[]) => items.map((u) => Object.fromEntries(Object.entries(u).filter(([k]) => !["last_login_at", "login_count", "updated_at", "email"].includes(k))));
    const seeded = (items: Json[]) => strip(items.filter((u) => typeof u.id === "number")).sort((a, b) => (a.id as number) - (b.id as number));
    const golden = (readGolden("admin.users.list")!.body as Json).data.items as Json[];
    const next = (got("admin.users.list").body as Json).data.items as Json[];
    const nextById = new Map(seeded(next).map((u) => [u.id, u]));
    for (const u of seeded(golden)) expect(nextById.get(u.id)).toEqual(u);
    // Station answers minus what the deviation removes.
    const rotate = got("admin.tps.qr.rotate").body as Json;
    expect(Object.keys(rotate.active_qr).sort()).toEqual(["created_at", "id", "is_active", "token_hint"]);
    const update = got("admin.tps.update").body as Json;
    const goldenUpdate = readGolden("admin.tps.update")!.body as Json;
    expect(firstDifference({ ...goldenUpdate, has_active_qr: false }, update)).toBeNull();
  });

  test("the seeded stations and their QR rows match the Go recording on the common columns", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, "snapshot.json"), "utf8")) as TableSnapshot[];
    const table = (snap: TableSnapshot[], name: string, keep: (row: Json) => boolean): TableSnapshot => {
      const t = snap.find((x) => x.table === name)!;
      const rows = t.rows.filter((r) => keep(r as Json));
      return { ...t, rows, count: rows.length };
    };
    const seeded = (r: Json) => typeof r.id === "number" && r.id <= 3;
    expect(table(golden, "tps", seeded).count).toBe(3);
    // `voting_date`, `created_at`, `updated_at` are relative to the seeding moment and masked by the snapshot.
    expect(compareSnapshots([table(golden, "tps", seeded)], [table(after, "tps", seeded)], [])).toEqual([]);
  });
});
