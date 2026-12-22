// pnpm rehearsal:prepare --state <absolute path outside the project> [--seed <n>] [--new-pass]
//
// Makes the made-up data of one pass: plan.json, roll.csv and the candidates' pictures. No network, no database.
// Repeating it does nothing while the present pass exists; --new-pass starts another one on the same counters
// (the ceilings hold for all passes of a state directory together).
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "../db/lib/db.mjs";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { seeded } from "../../tests/secrecy/lib/score";
import { Budget, CEILINGS } from "./lib/budget";
import { writeJson } from "./lib/files";
import { photo } from "./lib/image";
import { makePlan, rollCsv, VOTERS_WHO_VOTE } from "./lib/plan";
import { currentPass, lock, newPass, openRoot } from "./lib/state";

const say = (m: string) => console.log(`[rehearsal:prepare] ${m}`);
try {
  const { opts, rest } = parseArgs(process.argv.slice(2));
  const wrong = Object.entries(opts).filter(([k, v]) => !(["state", "seed"].includes(k) ? typeof v === "string" : k === "new-pass" && v === true));
  if (wrong.length > 0 || rest.length > 0 || typeof opts.state !== "string") throw new RefusedError("usage: --state <absolute path> [--seed <n>] [--new-pass]");
  const seed = Number(opts.seed ?? 36);
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RefusedError("--seed must be a whole number");
  const isNew = !fs.existsSync(opts.state);
  const root = openRoot(opts.state, true);
  if (isNew) say("new state directory: its counters start at ZERO. What rehearsals with another directory have used this month is not in them");
  const unlock = lock(root);
  try {
    const present = currentPass(root);
    if (present && opts["new-pass"] !== true) {
      say(`${path.basename(present)} is prepared already; --new-pass starts another one, for an emptied database`);
    } else {
      const plan = makePlan(seed);
      const dir = newPass(root, (d) => {
        const random = seeded(seed + 1);
        for (const c of plan.candidates) fs.writeFileSync(path.join(d, `calon-${c.number}.png`), photo(random, c.number - 1), { mode: 0o600 });
        fs.writeFileSync(path.join(d, "roll.csv"), rollCsv(plan.voters.filter((v) => !v.late)), { mode: 0o600 });
        writeJson(path.join(d, "plan.json"), plan);
      });
      const n = (f: (v: (typeof plan.voters)[number]) => boolean) => plan.voters.filter(f).length;
      say(`${path.basename(dir)} prepared from seed ${seed}: ${plan.voters.length} made-up voters, ${VOTERS_WHO_VOTE} of whom vote`);
      say(`online ${n((v) => v.channel === "ONLINE")}; ${plan.stations.map((s) => `${s.name} ${n((v) => v.channel === s.key)}`).join("; ")}; no vote ${n((v) => v.candidate === null)}`);
    }
    say(`ceilings over all passes: ${CEILINGS.requests} requests, ${CEILINGS.hashes} password hashes, ${CEILINGS.bytes / 1e6} MB; used: ${new Budget(path.join(root, "budget.json"))}`);
    say(`${root} will hold sessions and activation codes: delete it when the rehearsal is over`);
  } finally {
    unlock();
  }
} catch (e) {
  console.error(`[rehearsal:prepare] ${e instanceof RefusedError ? "REFUSED: " : ""}${(e as Error).message}`);
  process.exitCode = e instanceof RefusedError ? 3 : 2;
}
