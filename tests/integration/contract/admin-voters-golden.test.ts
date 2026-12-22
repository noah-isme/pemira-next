/**
 * Golden comparison of the voter roll (plan step 26) on the target seed: the scenario's `admin.dpt.*` and
 * `admin.voters.*` steps, played in-process as in admin-tps-users-golden.test.ts. The golden's run registered
 * three accounts and cast five ballots before these steps; the votes are set directly, and the self-registered
 * voters do not exist in Next (DEV-A1), so lists are compared row by row for the voters both have.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { firstDifference } from "../../contract/lib/compare";
import { runScenario } from "../../contract/lib/runner";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { startStorageStub } from "../support/storage-stub";
import { png } from "../support/voting";

const GOLDEN = path.resolve(__dirname, "../../contract/golden/steps");
const own = (id: string) => /^admin\.(dpt|voters)\./.test(id);
const PLAYED = STEPS.filter((s) => s.login === "admin" || own(s.id));

/** Answers that differ on purpose: pinned to Next's status, compared below as far as the deviation allows. */
const DIFFERS: Record<string, { deviation: string; status: number }> = {
  "admin.dpt.list.e1": { deviation: "DEV-V19", status: 200 },
  "admin.dpt.list.e1.filter": { deviation: "DEV-V19", status: 200 },
  "admin.dpt.list.e1.search": { deviation: "DEV-V19", status: 200 },
  "admin.dpt.list.e1.by-voter-id": { deviation: "DEV-V19", status: 200 },
  "admin.dpt.list.e1.after": { deviation: "DEV-V10", status: 200 },
  "admin.dpt.get.seeded": { deviation: "DEV-V20", status: 200 },
  "admin.dpt.get.new": { deviation: "DEV-V20", status: 200 },
  "admin.dpt.delete.studentD": { deviation: "DEV-V8", status: 409 },
  "admin.dpt.delete.again": { deviation: "DEV-V8", status: 409 },
  "admin.dpt.export.e1": { deviation: "DEV-V13", status: 200 },
  "admin.voters.all": { deviation: "DEV-V21", status: 200 },
  "admin.voters.get.broken": { deviation: "DEV-P3", status: 404 },
};

const unnumbered = <T>(v: T): T => JSON.parse(JSON.stringify(v).replace(/<id:\d+>/g, "<id>")) as T;
const golden = (id: string) => unnumbered(JSON.parse(fs.readFileSync(path.join(GOLDEN, `${id}.json`), "utf8")) as RecordedStep);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- normalized bodies are picked apart
type Json = any;

describe(`the voter roll against the Go goldens on ${testDb().engine} (step 26)`, () => {
  let recorded: RecordedStep[];
  let stub: Awaited<ReturnType<typeof startStorageStub>>;
  const got = (id: string) => recorded.find((r) => r.id === id)!.body as Json;

  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
    const { storage } = await import("@/server/storage");
    await storage().upload("signatures", "1/golden.png", png(), "image/png");
    const c = await connect();
    try {
      await c.query(
        `UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = CASE WHEN voter_id = 2 THEN 'TPS' ELSE 'ONLINE' END::voting_method,
                tps_id = CASE WHEN voter_id = 2 THEN 1 END, digital_signature_path = CASE WHEN voter_id = 1 THEN '1/golden.png' END
          WHERE election_id = 1 AND voter_id IN (1, 2, 3, 6)`,
      );
      await c.query("UPDATE voters SET email = '2000000001.baru@example.test' WHERE id = 1");
    } finally {
      await c.end();
    }
    const res = await runScenario(PLAYED, { baseUrl: "http://localhost/api/v1", transport: new CookieTransport(), oracle: false, fetch: dispatch });
    expect(res.skipped).toEqual([]);
    recorded = unnumbered(res.steps.filter((r) => own(r.id)));
  });
  afterAll(() => stub?.stop());

  test("every step equals its golden, except the listed deviations", () => {
    expect(recorded.length).toBe(STEPS.filter((s) => own(s.id)).length);
    const diffs: string[] = [];
    for (const c of recorded) {
      const dev = DIFFERS[c.id];
      if (dev) {
        if (c.status !== dev.status) diffs.push(`${c.id} (${dev.deviation}): status ${c.status}`);
        continue;
      }
      const g = golden(c.id);
      if (c.status !== g.status) diffs.push(`${c.id}: status ${g.status} != ${c.status}`);
      if (c.contentType !== g.contentType) diffs.push(`${c.id}: content type ${g.contentType} != ${c.contentType}`);
      if (c.envelope !== g.envelope) diffs.push(`${c.id}: envelope ${g.envelope} != ${c.envelope}`);
      const d = firstDifference(g.body, c.body);
      if (d) diffs.push(`${c.id}: ${d}`);
    }
    expect(diffs).toEqual([]);
  });

  test("the list rows of the seeded voters equal the golden's, field for field", () => {
    // Sign-ins happen in other suites; the signature link is only on the detail answer; the activation status is new (DEV-V19).
    const strip = (rows: Json[]) =>
      new Map(rows.filter((r) => typeof r.voter_id === "number").map((r) => [r.voter_id, Object.fromEntries(Object.entries(r).filter(([k]) => !["last_login_at", "digital_signature_url", "activation_status"].includes(k)))]));
    for (const id of ["admin.dpt.list.e1", "admin.dpt.list.e1.filter", "admin.dpt.list.e1.search"]) {
      const g = strip((golden(id).body as Json).data.items);
      expect(g.size, id).toBeGreaterThan(0);
      expect(strip(got(id).data.items), id).toEqual(g);
    }
    expect(got("admin.dpt.list.e1").data).toMatchObject({ page: 1, limit: 20, total_items: 7, total_pages: 1 });
    // `per_page` and `voter_id` are ignored, as in Go.
    expect(got("admin.dpt.list.e1.by-voter-id").data).toMatchObject({ limit: 50, total_items: 7 });
  });

  test("one voter: the golden's body plus the roll and academic status, an app link for the signature, and the account enrolment creates", () => {
    const seeded = got("admin.dpt.get.seeded");
    const g = golden("admin.dpt.get.seeded").body as Json;
    expect(seeded.status.digital_signature_url).toBe("/api/v1/admin/elections/1/voters/1/signature");
    expect(firstDifference({ ...g, election_voter_status: "VERIFIED", academic_status: "ACTIVE", status: { ...g.status, digital_signature_url: null } }, { ...seeded, status: { ...seeded.status, digital_signature_url: null } })).toBeNull();
    expect(firstDifference({ ...(golden("admin.dpt.get.new").body as Json), has_account: true, academic_status: "ACTIVE", election_voter_status: got("admin.dpt.get.new").election_voter_status }, got("admin.dpt.get.new"))).toBeNull();
    expect(got("admin.dpt.get.new").election_voter_status).toMatch(/^(PENDING|VERIFIED)$/);
  });

  test("GET /admin/voters: the shared voters equal the golden's", () => {
    const rows = (b: Json) => new Map((b.items as Json[]).filter((r) => typeof r.voter_id === "number").map((r) => [r.voter_id, r]));
    const g = rows(golden("admin.voters.all").body);
    const n = rows(got("admin.voters.all"));
    expect([...n.keys()].sort()).toEqual([...g.keys()].sort());
    for (const [id, row] of g) {
      // Voter 4: Go blanked the fields the upsert of the step before did not send; Next keeps them.
      if (id === 4) expect(n.get(4)).toMatchObject({ faculty_name: "Fakultas Contoh Teknik", email: "2000000004@example.test" });
      else expect(n.get(id), String(id)).toEqual(row);
    }
  });
});
