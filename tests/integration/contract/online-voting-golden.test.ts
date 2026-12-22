/**
 * Golden comparison of online voting (plan step 22): the scenario's sign-ins, casts, signature and the reads that
 * follow student A's vote, played in-process against the Route Handlers on the target seed.
 *
 * Left out: `voting.online.cast.blacklisted` and `.after-unblacklist`, which need the blacklist of step 26 (both are
 * registered skips; tests/integration/server/voting.test.ts covers BIW-5), and the cast after a station check-in.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compareSteps } from "../../contract/lib/compare";
import { activeAt, loadDeviations } from "../../contract/lib/deviations";
import { runScenario } from "../../contract/lib/runner";
import { CookieTransport } from "../../contract/lib/transport";
import type { RecordedStep } from "../../contract/lib/types";
import { STEPS } from "../../contract/scenario/steps";
import { dispatch } from "../support/dispatch";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";
import { startStorageStub } from "../support/storage-stub";
import { tally } from "../support/voting";

const ROOT = path.resolve(__dirname, "../../..");
const STEP = 22;
const LEFT_OUT = ["voting.online.cast.blacklisted", "voting.online.cast.after-unblacklist", "voting.online.cast.tps-voter.after-checkin"];
const AFTER = [
  "voter.complete-profile.studentA.after",
  "voter.election-status.studentA.after",
  "election.me-status.studentA.after",
  "voter.participation-stats.studentA.after",
];
const VOTING = STEPS.filter((s) => (/^voting\.(online|receipt)/.test(s.id) && !LEFT_OUT.includes(s.id)) || AFTER.includes(s.id));
const actors = new Set(VOTING.map((s) => s.as));
const PLAYED = STEPS.filter((s) => VOTING.includes(s) || (s.login && actors.has(s.login)) || s.id === "voter.change-password.lecturer" || s.login === "lecturer");

describe(`online voting against the Go goldens on ${testDb().engine} (step ${STEP})`, () => {
  let recorded: RecordedStep[];
  let stub: Awaited<ReturnType<typeof startStorageStub>>;

  beforeAll(async () => {
    stub = await startStorageStub();
    await loadTargetSeed();
    const res = await runScenario(PLAYED, { baseUrl: "http://127.0.0.1:3000/api/v1", transport: new CookieTransport(), oracle: false, fetch: dispatch });
    recorded = res.steps.filter((r) => VOTING.some((s) => s.id === r.id));
  });
  afterAll(() => stub?.stop());

  test("every voting step equals its golden outside the deviation register", () => {
    const golden = VOTING.map((s) => JSON.parse(fs.readFileSync(path.join(ROOT, "tests/contract/golden/steps", `${s.id}.json`), "utf8")) as RecordedStep);
    const rep = compareSteps(golden, recorded, activeAt(loadDeviations(path.join(ROOT, "docs/parity/deviations.md")), STEP));
    expect(rep.diffs).toEqual([]);
    // What is compared, and how, is part of the contract: a new register row must show up here.
    expect({ whole: rep.compared, status: rep.statusOnly.map((x) => x.id), skipped: rep.skipped.map((x) => x.id) }).toEqual({
      whole: ["election.me-status.studentA.after", "voter.participation-stats.studentA.after"],
      status: [
        "voting.online.cast.studentA",
        "voting.online.cast.studentA.again",
        "voting.online.signature.studentA",
        "voting.online.signature.missing",
        "voting.online.signature.not-voted",
        "voting.online.cast.lecturer",
        "voting.online.cast.staff",
        "voting.online.cast.other-election-candidate",
        "voting.online.cast.not-open",
        "voting.online.cast.anon",
        "voter.election-status.studentA.after",
        "voter.complete-profile.studentA.after",
      ],
      skipped: ["voting.online.cast.draft-candidate", "voting.online.cast.admin"],
    });
  });

  test("the scripted casts left the votes Go recorded for them", async () => {
    expect(await tally()).toEqual({ 1: 2, 2: 1 }); // studentA 1, lecturer 2, staff 1
  });
});
