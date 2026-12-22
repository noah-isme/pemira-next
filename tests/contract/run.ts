/**
 * Contract harness CLI (plan step 3).
 *
 *   record <outDir>                 run the scenario against CONTRACT_BASE_URL, write
 *                                   one JSON file per step, index.json, snapshot.json
 *                                   (if DATABASE_URL is set) and, for the Go oracle
 *                                   (CONTRACT_ORACLE=go), broken-in-go.json
 *   compare <goldenDir> <candDir> [--step N]
 *                                   compare two recordings; deviations from
 *                                   docs/parity/deviations.md (rows with From step <= N,
 *                                   default all) are skipped; exit 1 on any diff
 *   snapshot [out.json]             table snapshot of DATABASE_URL only
 *
 * Env: CONTRACT_BASE_URL (e.g. http://127.0.0.1:55435/api/v1), CONTRACT_AUTH_TRANSPORT
 * (bearer|cookie; default bearer for the Go oracle, else cookie), CONTRACT_STORAGE_ORIGIN (storage stub origin, masked), DATABASE_URL.
 */
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { compareSnapshots, compareSteps } from "./lib/compare";
import { activeAt, loadDeviations } from "./lib/deviations";
import { runScenario } from "./lib/runner";
import { normalizeSnapshot, snapshotTables, type TableSnapshot } from "./lib/snapshot";
import { transportFromEnv } from "./lib/transport";
import type { RecordedStep } from "./lib/types";
import { NOT_COVERED, STEPS } from "./scenario/steps";

const ROOT = resolve(__dirname, "../..");
const DEVIATIONS = join(ROOT, "docs/parity/deviations.md");
const stable = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

function assertLocal(url: string, what: string) {
  const h = new URL(url).hostname;
  if (!["127.0.0.1", "localhost", "::1"].includes(h)) throw new Error(`${what} must be local, got ${h}`);
}

async function record(outDir: string) {
  const base = process.env.CONTRACT_BASE_URL;
  if (!base) throw new Error("CONTRACT_BASE_URL is required");
  assertLocal(base, "CONTRACT_BASE_URL");
  const oracle = process.env.CONTRACT_ORACLE === "go";
  const transport = transportFromEnv();
  const origins = [process.env.CONTRACT_STORAGE_ORIGIN ?? ""].filter(Boolean);
  const res = await runScenario(STEPS, { baseUrl: base, transport, origins, oracle, log: (l) => process.stdout.write(`${l}\n`) });

  rmSync(join(outDir, "steps"), { recursive: true, force: true });
  mkdirSync(join(outDir, "steps"), { recursive: true });
  for (const s of res.steps) writeFileSync(join(outDir, "steps", `${s.id}.json`), stable(s));
  writeFileSync(
    join(outDir, "index.json"),
    stable({
      transport: transport.name,
      oracle: oracle ? "go" : "candidate",
      steps: res.steps.map((s) => ({ id: s.id, method: s.method, route: s.route, status: s.status })),
      skipped: res.skipped,
      notCovered: NOT_COVERED,
    }),
  );
  if (oracle) writeFileSync(join(outDir, "broken-in-go.json"), stable(res.broken));
  if (process.env.DATABASE_URL) {
    assertLocal(process.env.DATABASE_URL, "DATABASE_URL");
    writeFileSync(join(outDir, "snapshot.json"), stable(normalizeSnapshot(snapshotTables(process.env.DATABASE_URL), origins)));
  }
  const fives = res.steps.filter((s) => s.status >= 500).length;
  process.stdout.write(
    `\nrecorded ${res.steps.length} steps, ${res.broken.length} broken-in-Go (5xx, not golden), ${res.skipped.length} skipped, ${fives} 5xx in recording -> ${outDir}\n`,
  );
  if (oracle && fives > 0) throw new Error("a golden contains a 5xx response");
}

function readRecording(dir: string): { steps: RecordedStep[]; snapshot: TableSnapshot[] | null } {
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { steps: { id: string }[] };
  const files = new Set(readdirSync(join(dir, "steps")));
  const steps = index.steps.map((s) => {
    if (!files.has(`${s.id}.json`)) throw new Error(`${dir}: index lists ${s.id} but steps/${s.id}.json is missing`);
    return JSON.parse(readFileSync(join(dir, "steps", `${s.id}.json`), "utf8")) as RecordedStep;
  });
  let snapshot: TableSnapshot[] | null = null;
  try {
    snapshot = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")) as TableSnapshot[];
  } catch {
    snapshot = null;
  }
  return { steps, snapshot };
}

function compare(goldenDir: string, candDir: string, step?: number) {
  const devs = activeAt(loadDeviations(DEVIATIONS), step);
  const g = readRecording(goldenDir);
  const c = readRecording(candDir);
  const rep = compareSteps(g.steps, c.steps, devs);
  const tableDiffs = g.snapshot && c.snapshot ? compareSnapshots(g.snapshot, c.snapshot, devs) : [];
  const all = [...rep.diffs, ...tableDiffs];
  process.stdout.write(
    `compared ${rep.compared.length}, status-only ${rep.statusOnly.length}, skipped by deviation ${rep.skipped.length}` +
      `${step === undefined ? "" : ` (deviations active at step ${step})`}\n`,
  );
  for (const s of rep.skipped) process.stdout.write(`  skip ${s.id} (${s.deviation})\n`);
  for (const d of all) process.stdout.write(`DIFF ${d.id} [${d.kind}] ${d.detail}\n`);
  if (!g.snapshot || !c.snapshot) process.stdout.write("note: table snapshot missing on one side, not compared\n");
  process.stdout.write(all.length === 0 ? "OK: no differences\n" : `FAIL: ${all.length} difference(s)\n`);
  if (all.length > 0) process.exitCode = 1;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "record") return record(resolve(args[0] ?? join(ROOT, "tests/contract/golden")));
  if (cmd === "compare") {
    const i = args.indexOf("--step");
    const step = i >= 0 ? Number(args[i + 1]) : undefined;
    const pos = i >= 0 ? args.filter((_a, j) => j !== i && j !== i + 1) : args;
    if (pos.length < 2) throw new Error("usage: compare <goldenDir> <candidateDir> [--step N]");
    return compare(resolve(pos[0]), resolve(pos[1]), step);
  }
  if (cmd === "snapshot") {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required");
    assertLocal(url, "DATABASE_URL");
    const snap = stable(normalizeSnapshot(snapshotTables(url)));
    if (args[0]) writeFileSync(args[0], snap);
    else process.stdout.write(snap);
    return;
  }
  throw new Error("usage: run.ts record <outDir> | compare <golden> <candidate> [--step N] | snapshot [out]");
}

main().catch((e: unknown) => {
  process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
  process.exit(1);
});
