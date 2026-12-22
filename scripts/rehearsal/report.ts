// pnpm rehearsal:report --state <dir> [--vercel-file <json>] [--rehearse-local]
//
// Turns the measurements of the present pass into use per voter, projections for 200, 500 and 1,000 voters against the
// free plans, and the time an opening takes under the sign-in limits. Sends nothing. What cannot be seen from outside
// (active CPU, origin transfer, Supabase egress) comes from --vercel-file; without it those rows are assumptions and say so.
import fs from "node:fs";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { command, text, type Context } from "./lib/command";
import { Metrics, perRoute, table, type Sample } from "./lib/metrics";
import { HALF, QUOTAS, type Quota } from "./lib/quotas";
import { CURRENT, neededFor, simulate, type Limits } from "./lib/signin";
import { describeSplit, EXAMPLES } from "./lib/splits";
import { costOf, functionOf, panelPollsPerHour, perUnit, plus, pollsWhileWaiting, times, type Cost, type LoadRecord, type Weights } from "./lib/usage";

const ELECTORATES = [200, 500, 1000];
/** What is assumed about people; everything else is measured. */
const ASSUME = { online: 0.6, waitingMinutes: 5, publicVisits: 4, extraDashboards: 4, stations: 3, stationHours: 8, photoBytes: 3_000_000, signatureBytes: 50_000 };
const HASH_MS = 85; // docs/vercel-setup.md: one scrypt on the deployment
const GUESSED_MS = 15; // active CPU of an invocation without a figure

export type Figures = {
  /** Average active CPU in ms per invocation, by route as Vercel names it (`/api/v1/elections/[electionID]/results`); `proxy` for the proxy. */
  activeCpuMs?: Record<string, number>;
  /** Totals of the project over the hours of the rehearsal. */
  window?: { functionInvocations?: number; activeCpuSeconds?: number; fastOriginTransferMB?: number; supabaseEgressMB?: number };
};

function readFigures(c: Context): Figures | null {
  const file = text(c.opts, "vercel-file");
  if (!file) return null;
  const f = JSON.parse(fs.readFileSync(file, "utf8")) as Figures;
  const numbers = [...Object.entries(f.activeCpuMs ?? {}), ...Object.entries(f.window ?? {})];
  const wrong = numbers.filter(([, v]) => typeof v !== "number" || !Number.isFinite(v) || v < 0).map(([k]) => k);
  if (wrong.length > 0) throw new RefusedError(`--vercel-file: not a number: ${wrong.join(", ")}`);
  return f;
}

command("report", { values: ["vercel-file"] }, async (c) => {
  const { plan, journal } = c.pass;
  const samples = Metrics.read(c.pass.file("metrics.jsonl"));
  const loads = journal.under<LoadRecord>("load:").map(([id, r]) => ({ ...r, id: Number(id) }));
  const weights = journal.get<Weights>("weights");
  if (!journal.has("phase:exports") || loads.length === 0 || !weights) throw new RefusedError("the report needs a finished run and at least one load step");
  const stage = (...names: string[]) => samples.filter((s) => names.includes(s.stage));
  const figures = readFigures(c);

  // ------------------------------------------------------------ measured
  for (const r of loads) {
    const own = samples.filter((s) => s.stage.startsWith(`load${r.id}:`));
    const p95 = (route: string) => perRoute(own.filter((s) => s.route === route))[1]?.[3] ?? "-";
    console.log(`\nLoad step ${r.id}: ${r.voters} voters in ${r.seconds} s, ${own.length} requests, p95 of a vote ${p95("POST /api/v1/voting/online/cast")} ms, of a status poll ${p95("GET /api/v1/voting/tps/status")} ms, ${r.signIn.in} of ${r.signIn.tried} sign-ins done, ${r.signIn.locked} locked, at most ${r.serverConnections} database connections, ${r.failures} failures\n`);
    console.log(table(perUnit(r, own)));
  }
  console.log("\nExports\n");
  console.log(table([["file", "requests", "kB"], ...journal.under<{ bytes: number }>("export:").map(([n, x]) => [n, "1", (x.bytes / 1000).toFixed(1)])]));

  // ------------------------------------------------------------ units
  const casts = (...names: string[]) => stage(...names).filter((x) => x.route === "POST /api/v1/voting/online/cast").length;
  const atStations = plan.voters.filter((v) => v.candidate !== null && v.channel !== "ONLINE").length;
  const activated = journal.under("active:").length;
  /** A page visit with an empty cache: files as measured, pages as the functions they are. */
  const visit = (who: string, pages: (route: string) => boolean): Cost => {
    const html = costOf([...Map.groupBy(stage("pages").filter((s) => s.kind === "app" && pages(s.route)), (s) => s.route).values()].map((g) => g[0]));
    return { ...html, requests: weights[who].requests, bytes: weights[who].bytes };
  };
  const account = times(costOf(stage("run:accounts")), 1 / activated);
  const publicStages = loads.map((r) => `load${r.id}:public`);
  const publicVisit = plus(visit("visitor", (r) => ["GET /", "GET /kandidat", "GET /hasil"].includes(r)), times(costOf(stage(...publicStages).filter((s) => s.route.includes("/api/"))), 1 / loads.reduce((n, r) => n + (r.units.public ?? 0), 0)));
  const dashboardReads = stage("run:online").filter((s) => /auth\/me|elections\/current|\/status$|\/phases$/.test(s.route));
  const dashboard = times(costOf(dashboardReads), 1 / casts("run:online") / 2); // twice per vote: /dashboard and /voting
  const poll = (s: readonly Sample[]) => times(costOf(s), 1 / Math.max(1, s.length));
  const phonePoll = poll(samples.filter((s) => s.route === "GET /api/v1/voting/tps/status"));
  const panelPoll = poll(samples.filter((s) => s.stage.endsWith(":panels")));
  const online = plus(visit("online voter", (r) => ["GET /login", "GET /dashboard", "GET /voting"].includes(r)), account, times(costOf(stage("run:online", "run:rest")), 1 / casts("run:online", "run:rest")));
  const station = plus(visit("station voter", (r) => /^GET \/(login|dashboard|voting-tps.*)$/.test(r)), account, times(costOf(stage("run:stations")), 1 / atStations), times(phonePoll, pollsWhileWaiting(ASSUME.waitingMinutes)));
  const every = plus(times(publicVisit, ASSUME.publicVisits), times(dashboard, ASSUME.extraDashboards));
  const fixed = plus(costOf(stage("run:setup", "run:roll", "run:codes", "run:open", "run:close", "run:results", "run:exports")), times(panelPoll, ASSUME.stations * ASSUME.stationHours * panelPollsPerHour));
  const forVoters = (n: number) => plus(times(online, n * ASSUME.online), times(station, n * (1 - ASSUME.online)), times(every, n), fixed);
  const row = (name: string, x: Cost, hashes: number) => [name, x.requests.toFixed(0), x.invocations.toFixed(0), (x.bytes / 1e6).toFixed(2), String(hashes)];
  console.log(`\nUse per unit (an invocation is counted for every answer without x-vercel-cache HIT, STALE or PRERENDER, and for the proxy)\n`);
  console.log(table([["unit", "requests", "invocations", "MB", "hashes"], row("online voter, from activation to signature", online, 2), row(`station voter, with ${ASSUME.waitingMinutes} min of waiting`, station, 2), row("one visit to the public pages, empty cache", publicVisit, 0),
    row("one more look at the dashboard", dashboard, 0), row("one status poll of a phone", phonePoll, 0), row("one poll of a panel", panelPoll, 0), row(`fixed: administration, exports, ${ASSUME.stations} panels for ${ASSUME.stationHours} h`, fixed, 4)]));
  const heavy = journal.get<[string, number][]>("heavy") ?? [];
  if (heavy.length > 0) console.log(`Heavy files every first visit downloads: ${heavy.map(([f, b]) => `${decodeURI(f)} ${(b / 1e6).toFixed(2)} MB`).join(", ")}.`);

  // ------------------------------------------------------------ projections
  const own = new Map(Object.entries(figures?.activeCpuMs ?? {}).map(([k, v]) => [functionOf(k), v]));
  const windowOf = figures?.window;
  const counted = costOf(samples);
  const average = windowOf?.activeCpuSeconds !== undefined ? (windowOf.activeCpuSeconds * 1000) / (windowOf.functionInvocations ?? counted.invocations) : null;
  const HASHING = ["/api/v1/auth/login", "/api/v1/auth/set-password"];
  const cpuOf = (route: string) => own.get(route) ?? (HASHING.includes(route) ? GUESSED_MS + HASH_MS : (average ?? GUESSED_MS));
  const perInvocation = (mb: number | undefined) => (mb === undefined ? null : (mb * 1e6) / (windowOf?.functionInvocations ?? counted.invocations));
  const originEach = perInvocation(windowOf?.fastOriginTransferMB);
  const egressEach = perInvocation(windowOf?.supabaseEgressMB);
  const growth = (journal.need<number>("size:after") - journal.need<number>("size:before")) / plan.voters.length;
  const empty = journal.need<number>("size:before");
  const project = (n: number): Record<Quota, number> => {
    const x = forVoters(n);
    return {
      requests: x.requests, invocations: x.invocations, transfer: x.bytes / 1e9, origin: (originEach === null ? x.origin : originEach * x.invocations) / 1e9,
      cpu: Object.entries(x.routes).reduce((s, [r, k]) => s + cpuOf(r) * k, 0) / 3_600_000, memory: (x.wallMs / 3_600_000) * 2,
      // Unknown without the figure: twice what the functions answered. Every signature is also read once, for the sheets.
      egress: ((egressEach === null ? 2 * x.origin : egressEach * x.invocations) + n * ASSUME.online * ASSUME.signatureBytes) / 1e9,
      cachedEgress: (n * plan.candidates.length * ASSUME.photoBytes) / 1e9,
      database: (empty + n * growth) / 1e6, storage: (n * ASSUME.online * ASSUME.signatureBytes + plan.candidates.length * ASSUME.photoBytes) / 1e6,
    };
  };
  const projected = ELECTORATES.map(project);
  const basis: Partial<Record<Quota, string>> = {
    origin: originEach === null ? "upper bound: all bytes of invoked answers" : "from --vercel-file",
    cpu: own.size > 0 || average !== null ? "from --vercel-file" : `ASSUMED ${GUESSED_MS} ms per invocation, ${HASH_MS} ms more per hash`,
    memory: "upper bound: measured time x 2 GB, no sharing", egress: egressEach === null ? "ASSUMED twice the answers, plus signatures" : "from --vercel-file, plus signatures",
    cachedEgress: "WORST CASE: photos of 3 MB, the largest allowed, seen once by each voter; 300 kB photos need a tenth", storage: "largest signature allowed (50 kB)",
  };
  const show = (v: number) => (v >= 1000 ? Math.round(v).toLocaleString("en") : v >= 10 ? v.toFixed(0) : v.toFixed(2));
  console.log(`\nOne election month against the free plans. Assumed: ${ASSUME.online * 100} % vote online; each voter opens the public pages ${ASSUME.publicVisits} times with an empty cache and the dashboard ${ASSUME.extraDashboards} times more.\n`);
  console.log(table([["quota", "limit", ...ELECTORATES.map((n) => `${n} voters`), "basis"],
    ...(Object.keys(QUOTAS) as Quota[]).map((q) => {
      const { name, limit, unit } = QUOTAS[q];
      return [name, `${show(limit)} ${unit}`.trim(), ...projected.map((p) => `${show(p[q])} (${((p[q] / limit) * 100).toFixed(1)} %)${p[q] > limit * HALF ? " OVER HALF" : ""}`), basis[q] ?? "measured"];
    })]));
  const over = (Object.keys(QUOTAS) as Quota[]).flatMap((q) => projected.flatMap((p, i) => (p[q] > QUOTAS[q].limit * HALF ? [`${QUOTAS[q].name} at ${ELECTORATES[i]} voters`] : [])));
  console.log(over.length > 0 ? `\nOVER HALF OF A LIMIT: ${over.join("; ")}.` : "\nNothing is over half of a limit.");
  const stored = journal.get<{ signatures: number; signatureBytes: number; mediaBytes: number }>("storage");
  if (stored && stored.signatureBytes > 0) console.log(`Stored in this rehearsal: ${stored.signatures} signatures ${(stored.signatureBytes / 1000).toFixed(0)} kB, photos ${(stored.mediaBytes / 1000).toFixed(0)} kB; database ${(growth / 1000).toFixed(1)} kB per voter.`);
  else console.log(`Database: ${(growth / 1000).toFixed(1)} kB per voter in this rehearsal (Storage sizes are not reported here).`);
  if (windowOf?.functionInvocations !== undefined) console.log(`Check: the driver counts ${counted.invocations} invocations in this pass, Vercel ${windowOf.functionInvocations}.`);

  const routes = Object.entries(counted.routes).sort((a, b) => b[1] - a[1]);
  const missing = routes.filter(([r]) => !own.has(r));
  if (missing.length > 0) {
    const from = samples.length;
    console.log(`\nFigures needed in --vercel-file for ${from} requests of this pass (Vercel: Observability > Functions, by route, average active CPU; Usage for the totals; Supabase: Usage > Egress). Routes without a figure:\n`);
    const known = missing.slice(0, 14).map(([r]) => [r.replaceAll("{id}", "[id]"), 0]);
    console.log(JSON.stringify({ activeCpuMs: Object.fromEntries(known), window: { functionInvocations: 0, activeCpuSeconds: 0, fastOriginTransferMB: 0, supabaseEgressMB: 0 } }, null, 1));
  }

  signIns();
  console.log("\nWhat the results show and hide with about 200 votes\n");
  for (const s of EXAMPLES) console.log(`${describeSplit(s)}\n`);
  return 0;
});

/** The opening of voting under the sign-in limits, and what a flood of sign-ins would cost. */
function signIns(): void {
  const cpu = (hashes: number) => (hashes * HASH_MS) / 1000;
  const time = (l: Limits, voters: number, addresses: number, activate: boolean) => {
    const r = simulate(l, { voters, addresses, activate });
    return r ? `${r.minutes} min${r.locked > 0 ? ` (${r.locked} locked out up to ${l.pairWindowMinutes} min)` : ""}` : "not on one day: some reach the daily limit";
  };
  console.log(`\nEverybody signs in at the opening, at the present limits (${CURRENT.ip} per address, ${CURRENT.cap} in all, per minute; ${CURRENT.pair} tries per person and address in 15 minutes)\n`);
  const kinds: [string, number, boolean][] = ELECTORATES.flatMap((n): [string, number, boolean][] => [[`${n}, activated on an earlier day`, n, false], [`${n}, activate and sign in at the opening`, n, true]]);
  console.log(table([["voters", "1 address", "5 addresses", "one each"], ...kinds.map(([name, n, a]) => [name, time(CURRENT, n, 1, a), time(CURRENT, n, 5, a), time(CURRENT, n, n, a)])]));
  console.log("A refused try counts against the person, so after 5 refusals at a busy address or cap the person waits for the next quarter of an hour.\n");
  const day = (l: Limits) => cpu(l.cap * 1440) / 3600;
  const known = cpu(200 * CURRENT.identifier) / 3600;
  const needed: [string, Limits, number][] = [["present limits", CURRENT, 200], ...([[5, false], [5, true], [10, false], [10, true]] as [number, boolean][]).map(([m, a]): [string, Limits, number] => [`200 from one address in ${m} min${a ? ", with activation" : ""}`, neededFor(200, m, a).limits, a ? 400 : 200])];
  console.log(table([["goal", "AUTH_IP_LIMIT_PER_MINUTE", "AUTH_HASH_CAP_PER_MINUTE", "legitimate CPU", "flood at the cap, per day", "per month", "4 h are gone after"],
    ...needed.map(([name, l, hashes]) => [name, String(l.ip), String(l.cap), `${cpu(hashes).toFixed(0)} s`, `${day(l).toFixed(2)} h`, `${(day(l) * 30).toFixed(0)} h`, `${((QUOTAS.cpu.limit / day(l)) * 24).toFixed(0)} h`])]));
  console.log(`A flood at the cap needs that many different accounts with a password: AUTH_IDENTIFIER_LIMIT (${CURRENT.identifier} tries a day per account) holds 200 accounts to ${known.toFixed(2)} h of CPU a day, ${(known * 30).toFixed(1)} h a month, whatever the cap.`);
  console.log(`${HASH_MS} ms per hash. New limits work only after a new deployment.`);
}
