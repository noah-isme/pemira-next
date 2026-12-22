/**
 * Golden comparison of admin candidates and media (plan step 25) on the target seed, on this engine.
 *
 * The contract runner plays the scenario's `admin.candidates.*` steps against the Route Handlers in-process, with
 * the storage stand-in under the real bucket limits. Sign-in is stood in for by a session row and the access
 * cookie, so this file does not depend on the sign-in endpoints.
 *
 * DEV-K1..K5 skip the candidate endpoints whole (no `stats` before sealing); their own check here compares each
 * with its golden minus exactly `stats`, `qr_code` and `photo_media_id` (Go never recorded the profile photo as
 * a media row). The steps whose answer differs on purpose are listed with their deviation.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, firstDifference } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch } from "../support/dispatch";
import { connect, testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { startCandidateStorageStub } from "../support/candidate-storage-stub";

// The Go recording's bucket is named `media`, and the name is part of `photo_url`.
const stub = await startCandidateStorageStub("media");

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
const BASE = "http://127.0.0.1:3000/api/v1";

const PLAYED = STEPS.filter((s) => s.login === "admin" || s.login === "studentC" || s.id.startsWith("admin.candidates."));
const COMPARED = PLAYED.filter((s) => s.id.startsWith("admin.candidates."));

/** Answers that differ on purpose: not compared to the golden, but pinned to what Next answers. */
const DIFFERS: Record<string, { deviation: string; status: number }> = {
  "admin.candidates.qr.generate.new": { deviation: "DEV-K6", status: 404 },
  "admin.candidates.qr.generate.c1": { deviation: "DEV-K6", status: 404 },
  "admin.candidates.qr.generate.c1.rotate": { deviation: "DEV-K6", status: 404 },
  "admin.candidates.media.profile.delete": { deviation: "DEV-K11", status: 204 },
  "admin.candidates.delete.new": { deviation: "DEV-K7", status: 409 },
  "admin.candidates.delete.new.again": { deviation: "DEV-K7", status: 409 },
  "admin.candidates.list.e1.after-delete": { deviation: "DEV-K8", status: 200 },
};

const readGolden = (id: string) => JSON.parse(fs.readFileSync(path.join(GOLDEN, "steps", `${id}.json`), "utf8")) as RecordedStep;

const REMOVED = new Set(["stats", "qr_code", "photo_media_id"]);
function withoutRemovedFields(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutRemovedFields);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>)
      .filter(([k]) => !REMOVED.has(k))
      .map(([k, x]) => [k, withoutRemovedFields(x)]),
  );
}
/** The envelope names the body's keys; take the removed ones out of it too. */
const envelope = (e: string) => e.replace(/\{([^}]*)\}/, (_m, keys: string) => `{${keys.split(",").filter((k) => !REMOVED.has(k)).join(",")}}`);

async function standInFetch(url: string, init: RequestInit): Promise<Response> {
  if (new URL(url).pathname !== "/api/v1/auth/login") return dispatch(url, init);
  const { query } = await import("@/server/db");
  const { username } = JSON.parse(String(init.body)) as { username: string };
  const { rows } = await query<{ id: number }>("SELECT id FROM user_accounts WHERE username = $1", [username]);
  return new Response("{}", { headers: { "content-type": "application/json", "set-cookie": await sessionCookie(rows[0].id) } });
}

describe(`admin candidates against the Go goldens on ${testDb().engine} (step 25)`, () => {
  let recorded: RecordedStep[];
  let after: TableSnapshot[];

  beforeAll(async () => {
    await loadTargetSeed();
    const res = await runScenario(PLAYED, { baseUrl: BASE, origins: [stub.url], transport: new CookieTransport(), oracle: false, fetch: standInFetch });
    expect(res.skipped).toEqual([]);
    recorded = res.steps.filter((r) => COMPARED.some((s) => s.id === r.id));
    const c = await connect();
    try {
      after = normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  });
  afterAll(() => stub.stop());

  test("every admin candidate step equals its golden minus `stats` and `qr_code`, except the listed deviations", () => {
    expect(recorded.length).toBe(COMPARED.length);
    expect(recorded.length).toBeGreaterThanOrEqual(30);
    const diffs: string[] = [];
    for (const c of recorded) {
      expect(JSON.stringify(c.body), c.id).not.toMatch(/"stats"|total_votes|percentage|qr_code/);
      const dev = DIFFERS[c.id];
      if (dev) {
        if (c.status !== dev.status) diffs.push(`${c.id} (${dev.deviation}): status ${c.status}`);
        continue;
      }
      const g = readGolden(c.id);
      if (c.status !== g.status) diffs.push(`${c.id}: status ${g.status} != ${c.status}`);
      if (c.contentType !== g.contentType) diffs.push(`${c.id}: content type ${g.contentType} != ${c.contentType}`);
      if (envelope(g.envelope) !== envelope(c.envelope)) diffs.push(`${c.id}: envelope ${g.envelope} != ${c.envelope}`);
      const d = firstDifference(withoutRemovedFields(g.body), withoutRemovedFields(c.body));
      if (d) diffs.push(`${c.id}: ${d}`);
    }
    expect(diffs).toEqual([]);
  });

  test("the gallery rows and the seeded candidates match the Go recording on the common columns", () => {
    const golden = JSON.parse(fs.readFileSync(path.join(GOLDEN, "snapshot.json"), "utf8")) as TableSnapshot[];
    const table = (snap: TableSnapshot[], name: string, keep: (row: { id: unknown }) => boolean = () => true): TableSnapshot => {
      const t = snap.find((x) => x.table === name)!;
      const rows = t.rows.filter((r) => keep(r as { id: unknown }));
      return { ...t, rows, count: rows.length };
    };
    const seeded = (r: { id: unknown }) => typeof r.id === "number" && r.id <= 3;
    expect(table(golden, "candidates", seeded).count).toBe(3);
    expect(compareSnapshots([table(golden, "candidates", seeded)], [table(after, "candidates", seeded)], [])).toEqual([]);
    expect(table(golden, "candidate_media").count).toBeGreaterThanOrEqual(1);
    expect(compareSnapshots([table(golden, "candidate_media")], [table(after, "candidate_media")], activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), 25))).toEqual([]);
  });
});
