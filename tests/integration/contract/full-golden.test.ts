/**
 * The full golden comparison (plan step 34): the whole scenario of tests/contract/scenario/steps.ts, in order and on one
 * database, played in-process against the Route Handlers and compared with the Go recording, tables included, under
 * the complete deviation register. The per-step golden tests next to this file compare the endpoints of their step in
 * more detail; this one shows that nothing outside the register differs once everything runs together.
 *
 * Three requests are translated, because their Go form is not ported and later answers depend on what they leave
 * behind: the voter's QR (DEV-V1), manual check-in by NIM (DEV-X3), and a new sign-in of student C after the blacklist
 * ended the first session (DEV-V11). The endpoints themselves are register rows and are not compared.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareSnapshots, compareSteps } from "../../contract/lib/compare";
import { loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { normalizeSnapshot, snapshotTablesAsync, type TableSnapshot } from "../../contract/lib/snapshot";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep, SkippedEntry, Step } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { loadTargetSeed } from "../support/seed";
import { startStorageStub } from "../support/storage-stub";

const ROOT = path.resolve(__dirname, "../../..");
const GOLDEN = path.join(ROOT, "tests/contract/golden");
const read = <T>(file: string) => JSON.parse(fs.readFileSync(path.join(GOLDEN, file), "utf8")) as T;
/**
 * Generated ids and UUIDs are numbered over a whole recording, and Go created rows that Next does not (DEV-A1). The media
 * bucket of the oracle was called `media`; the name is configuration.
 */
const unnumbered = <T>(v: T): T =>
  JSON.parse(JSON.stringify(v).replace(/<(id|uuid):\d+>/g, "<$1>").replaceAll(`/public/${process.env.SUPABASE_MEDIA_BUCKET}/`, "/public/media/")) as T;

const SIGN_IN_AGAIN: Step = { ...STEPS.find((s) => s.id === "auth.login.studentC")!, id: "translated.login.studentC" };
const PLAYED = STEPS.flatMap((s) => (s.id === "admin.dpt.unblacklist" ? [s, SIGN_IN_AGAIN] : [s]));

async function translated(url: string, init: RequestInit): Promise<Response> {
  const { origin, pathname } = new URL(url);
  if (init.method === "GET" && /^\/api\/v1\/voters\/\d+\/tps\/qr$/.test(pathname)) {
    await dispatch(`${origin}/api/v1/voters/me/tps/qr`, init);
  }
  if (init.method === "POST" && pathname.endsWith("/checkin/manual")) {
    const { registration_code } = JSON.parse(String(init.body)) as { registration_code?: string };
    return dispatch(url, { ...init, body: JSON.stringify({ nim: registration_code }) });
  }
  return dispatch(url, init);
}

describe(`the whole scenario against the Go goldens on ${testDb().engine}`, () => {
  const devs = loadDeviations(path.join(ROOT, "docs/parity/deviations.md"));
  let stub: Awaited<ReturnType<typeof startStorageStub>>;
  let recorded: RecordedStep[];
  let skipped: SkippedEntry[];
  let after: TableSnapshot[];

  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
    const c = await connect();
    try {
      // The oracle seed left the voter-side copy of election 6's votes null (see voter-self-golden.test.ts).
      await c.query("UPDATE election_voters SET voted_at = NULL WHERE election_id = 6");
      const res = await runScenario(PLAYED, { baseUrl: "http://localhost/api/v1", origins: [stub.url], transport: new CookieTransport(), oracle: false, fetch: translated });
      recorded = res.steps.filter((s) => s.id !== SIGN_IN_AGAIN.id);
      skipped = res.skipped;
      after = normalizeSnapshot(await snapshotTablesAsync(async (sql) => (await c.query({ text: sql, rowMode: "array" })).rows.map((r) => String(r[0]))));
    } finally {
      await c.end();
    }
  });
  afterAll(() => stub?.stop());

  test("every answer equals its golden outside the deviation register", () => {
    const golden = read<{ steps: { id: string }[] }>("index.json").steps.map((s) => read<RecordedStep>(`steps/${s.id}.json`));
    const rep = compareSteps(unnumbered(golden), unnumbered(recorded), devs);
    expect(rep.diffs).toEqual([]);
    expect(rep.compared.length + rep.statusOnly.length + rep.skipped.length).toBe(golden.length);
    // How much is really compared is part of the gate: a new register row shows up here.
    expect({ whole: rep.compared.length, status: rep.statusOnly.length, skipped: rep.skipped.length }).toEqual({ whole: 120, status: 56, skipped: 97 });
    expect(recorded.filter((s) => s.status >= 500)).toEqual([]);

    // DEV-O11: the golden's voter is there, plus the one whose check-in Go's blacklist erased.
    type Allocation = { data: { voters: { voter_id: number }[] } };
    const voters = (steps: RecordedStep[]) => (steps.find((s) => s.id === "admin.tps.allocation.tps1")!.body as Allocation).data.voters;
    expect(voters(golden)).toEqual([expect.objectContaining({ voter_id: 7 })]);
    expect(voters(recorded).filter((v) => v.voter_id !== 4)).toEqual(voters(golden));
  });

  test("steps that could not run lack something only Go hands out", () => {
    expect(skipped.map((s) => s.id)).toEqual(["auth.me.newStudent", "voting.online.cast.draft-candidate", "tps-panel.checkin.scan.studentB"]);
  });

  test("the tables end up as Go left them outside the deviation register", () => {
    const golden = read<TableSnapshot[]>("snapshot.json").map((t) =>
      // Go accepted one ballot for the DRAFT candidate 3 (DEV-V17).
      t.table === "votes" ? { ...t, rows: t.rows.filter((r) => (r as { candidate_id: number }).candidate_id !== 3) } : t,
    );
    expect(compareSnapshots(unnumbered(golden), unnumbered(after), devs)).toEqual([]);
  });
});
