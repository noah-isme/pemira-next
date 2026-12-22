// pnpm rehearsal:load --state <dir> --target <url> [--voters 200] [--seconds 60] [--stages pages,signin,session,station,public]
//                     [--concurrency 100] [--bypass-file <file>] [--rehearse-local] [--apply]
//
// The burst when voting opens, between `rehearsal:run --phases vote` and `--phases close`. The stages run at the same
// time for about a minute: `signin` (everybody signs in at once and obeys Retry-After), `session` (dashboard, ballot,
// vote, signature), `station` (phones and panels polling) and `public` (visitors). `pages` first measures the weight of
// each page, once. The votes are those the script reserves for this step, so the tallies still equal the script; once
// they are cast, a repeat sends the same ballots with the same keys, which changes nothing.
import { PANEL_POLL, PHONE_POLL } from "../../src/config/polling";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { assertClean, command, online, recordingObjects, text, wholeNumber, type Online } from "./lib/command";
import { withReader } from "./lib/db";
import { Browser, expectReply, NoAnswerError, sleep } from "./lib/http";
import { perRoute, table, type Sample } from "./lib/metrics";
import { nextLoadId, perUnit, type LoadRecord, type Weights } from "./lib/usage";
import { operatorOf, passwordOf, takesPart, type StationKey, type Voter } from "./lib/plan";
import { Play, readBallot, readDashboard } from "./lib/play";

const STAGES = ["pages", "signin", "session", "station", "public"] as const;
type StageName = (typeof STAGES)[number];
/** Pages of one visit, as separate page loads in one browser cache. */
const JOURNEYS: Record<string, string[]> = {
  "online voter": ["/login", "/dashboard", "/voting"],
  "station voter": ["/login", "/dashboard", "/voting-tps", "/voting-tps/scanner", "/voting-tps/validate", "/voting-tps/vote", "/voting-tps/success"],
  operator: ["/admin/login", "/tps-panel", "/tps-panel/scan-qr"],
  visitor: ["/", "/kandidat", "/hasil"],
};

command("load", { flags: ["apply"], values: ["target", "bypass-file", "voters", "seconds", "stages", "concurrency"] }, (c) =>
  online(c, async (o) => {
    const { journal, plan, budget } = c.pass;
    const n = wholeNumber(c.opts, "voters", 200, 1, 400);
    const seconds = wholeNumber(c.opts, "seconds", 60, 5, 120);
    const stages = (text(c.opts, "stages")?.split(",") ?? [...STAGES]) as StageName[];
    if (stages.some((x) => !STAGES.includes(x))) throw new RefusedError(`stages: ${STAGES.join(", ")}`);
    if (!journal.has("phase:hostile")) throw new RefusedError("run rehearsal:run --phases vote first");
    if (journal.has("closed")) throw new RefusedError("voting is closed already");
    // Measured locally: 22 requests per simulated voter and minute with all stages, and one hash if it gets in.
    const need = { requests: Math.ceil((n * 25 * Math.max(60, seconds)) / 60) + 200, hashes: stages.includes("signin") ? n : 0, bytes: n * 150_000 };
    for (const k of ["requests", "hashes", "bytes"] as const) {
      if (need[k] > budget.left(k)) throw new RefusedError(`this step could need ${need[k]} ${k} and ${budget.left(k)} are left under the ceiling`);
    }
    await assertClean(c);
    const id = nextLoadId(journal);
    const label = (s: StageName | "panels") => `load${id}:${s}`;
    if (c.opts.apply !== true) {
      c.say(`would simulate ${n} voters for ${seconds} s (${stages.join(", ")}): at most about ${need.requests} requests and ${need.hashes} hashes. Add --apply to do it`);
      return 0;
    }

    journal.put(`load-started:${id}`, new Date().toISOString()); // a killed step keeps its samples under its own number
    const play = new Play(plan, journal, o.wire, null, 6000, label("session"));
    if (stages.includes("pages") && !journal.has("weights")) journal.put("weights", await weigh(o, play));

    const people = plan.voters.filter((v) => takesPart(v) && v.absent !== "blacklisted" && journal.has(`cookies:${v.nim}`));
    const wave = people.filter((v) => v.wave === "load");
    const voters = [...wave, ...people.filter((v) => v.channel === "ONLINE" && v.wave !== "load")];
    const atStation = people.filter((v) => v.channel !== "ONLINE");
    const take = (from: Voter[], many: number) => Array.from({ length: many }, (_, i) => from[i % from.length]);
    const units: LoadRecord["units"] = {
      signin: n, session: Math.round(n * 0.6), station: Math.round(n * 0.4), panels: 3, public: Math.round(n / 2),
    };
    const signIn = { tried: 0, in: 0, waiting: 0, locked: 0 };
    let failures = 0;
    const end = performance.now() + seconds * 1000;
    const left = () => end - performance.now();
    /** Everybody within a quarter of the time, as when a door opens. */
    const arrive = () => sleep(Math.random() * seconds * 250);
    const think = () => sleep(1000 + Math.random() * 2000);
    const quietly = async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (e) {
        if ((e as Error).name === "CeilingError") throw e;
        if (failures++ < 5) c.say(`  failed: ${(e as Error).message}`);
        if (e instanceof NoAnswerError) await sleep(2000);
      }
    };

    const work: Record<Exclude<StageName, "pages">, () => Promise<unknown>[]> = {
      signin: () => take(people, n).map((v) => quietly(async () => {
        const b = new Browser(o.wire, label("signin"));
        signIn.tried++;
        const reply = await b.request("POST", "/api/v1/auth/login", { json: { username: v.nim, password: passwordOf(plan, v.nim) }, hash: true, patienceMs: left() });
        if (reply.status === 200) signIn.in++;
        else if (Number(reply.headers["retry-after"]) > 60) signIn.locked++;
        else signIn.waiting++;
      })),
      session: () => take(voters, units.session!).map((v, i) => quietly(async () => {
        const secondDevice = i >= voters.length; // more simulated than there are: only looks
        const b = play.voter(v);
        await arrive();
        await b.page("/dashboard");
        if (!secondDevice && v.wave === "load" && !journal.has(`voted:${v.nim}`)) {
          await think();
          await b.page("/voting");
          return play.voteOnline(v);
        }
        await readDashboard(b, play.electionId);
        await think();
        await b.page("/voting");
        await readBallot(b, play.electionId);
        await think();
        if (!secondDevice || journal.has(`voted:${v.nim}`)) await play.castOnline(v); // the same ballot again: the confirmation, and no second vote
      })),
      station: () => [
        ...take(atStation, units.station!).map((v) => quietly(async () => {
          play.voter(v).stage = label("station"); // `session` uses online voters only
          await sleep(Math.random() * PHONE_POLL.fastMs);
          for (const from = performance.now(); left() > 0; ) {
            await play.voter(v).get("/voting/tps/status");
            await sleep(performance.now() - from < PHONE_POLL.fastForMs ? PHONE_POLL.fastMs : PHONE_POLL.slowMs);
          }
        })),
        ...(["A", "B", "C"] as StationKey[]).map((key) => quietly(async () => {
          const b = new Browser(o.wire, label("panels"), journal.get(`cookies:${operatorOf(key)}`), (jar) => journal.put(`cookies:${operatorOf(key)}`, jar));
          for (; left() > 0; await sleep(PANEL_POLL.busyMs)) await b.get(`${play.panel(key)}/checkins?status=OPEN`);
        })),
      ],
      public: () => Array.from({ length: units.public! }, () => quietly(async () => {
        const b = new Browser(o.wire, label("public"));
        await sleep(Math.random() * seconds * 700);
        await b.page("/");
        await b.get("/elections/current");
        await think();
        await b.page("/kandidat");
        await b.get(`/elections/${play.electionId}/candidates?page=1&limit=500`);
        await think();
        await b.page("/hasil");
        await b.get(`/elections/${play.electionId}/results`);
      })),
    };

    c.say(`${n} simulated voters for ${seconds} s: ${stages.join(", ")}`);
    const before = o.wire.metrics.here.length;
    let serverConnections = 0;
    let running = true;
    const watch = withReader(c, async (db) => {
      while (running) {
        await db.query("SELECT pg_stat_clear_snapshot()");
        serverConnections = Math.max(serverConnections, (await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")).rows[0].n);
        await sleep(2000);
      }
    });
    try {
      await recordingObjects(c, () => Promise.all(stages.flatMap((s) => (s === "pages" ? [] : work[s]()))));
    } finally {
      running = false;
      await watch.catch(() => c.say("the number of database connections could not be read"));
    }
    const rec: LoadRecord = { id, voters: n, seconds, stages, units, signIn, failures, serverConnections };
    journal.put(`load:${id}`, rec);
    const samples = o.wire.metrics.here.slice(before);
    console.log(table(perRoute(samples)));
    c.say(summary(rec, samples));
    console.log(table(perUnit(rec, samples)));
    const server = samples.filter((s) => s.status >= 500 && s.status !== 503).length;
    if (server > 0 || failures > 0) c.say(`${server} server errors, ${failures} failed simulated voters`);
    return server > 0 || failures > 0 ? 1 : 0;
  }),
);

function summary(r: LoadRecord, samples: readonly Sample[]): string {
  const mb = samples.reduce((n, s) => n + s.in + s.out, 0) / 1e6;
  return (
    `${samples.length} requests, ${mb.toFixed(1)} MB; signed in within ${r.seconds} s: ${r.signIn.in} of ${r.signIn.tried}, ` +
    `still waiting ${r.signIn.waiting}, locked out for longer than a minute ${r.signIn.locked}; at most ${r.serverConnections} database connections`
  );
}

/** What a phone downloads the first time: every page with the files it names, each file once per visit. */
async function weigh(o: Online, play: Play): Promise<Weights> {
  const known = new Map<string, number>();
  const lastBytes = () => o.wire.metrics.here.at(-1)!.in; // nothing else is sent meanwhile
  const fetchFile = async (path: string) => {
    if (!known.has(path)) {
      expectReply(path, await new Browser(o.wire, "pages").page(path), 200);
      known.set(path, lastBytes());
    }
    return known.get(path)!;
  };
  const online = play.plan.voters.find((v) => v.wave === "first" && !v.switches)!;
  const who: Record<string, Browser> = {
    "online voter": play.voter(online), "station voter": play.voter(play.plan.voters.find((v) => v.channel === "A")!), operator: play.operator("A"), visitor: play.stranger(),
  };
  const out: Weights = {};
  for (const [name, pages] of Object.entries(JOURNEYS)) {
    const had = new Set<string>();
    out[name] = { requests: 0, bytes: 0 };
    for (const page of pages) {
      const b = page.endsWith("/login") ? new Browser(o.wire, "pages") : who[name];
      const before = b.stage;
      b.stage = "pages";
      const reply = await b.page(page).finally(() => (b.stage = before));
      out[name].requests++;
      out[name].bytes += lastBytes();
      const html = expectReply(page, reply, 200).body.toString("utf8");
      const named = [
        ...(html.match(/\/_next\/static\/[A-Za-z0-9_./~%@()[\]-]+\.(?:js|css|woff2)/g) ?? []),
        ...[...html.matchAll(/<img[^>]* src="(\/[^"/][^"]*)"/g)].map((m) => encodeURI(m[1].replaceAll("&amp;", "&"))),
        ...["/favicon-32x32.png", "/manifest.json"],
      ];
      const files = [...new Set(named)].filter((f) => !had.has(f));
      for (const f of files) {
        had.add(f);
        out[name].requests++;
        out[name].bytes += await fetchFile(f);
      }
    }
    o.say(`first visit, ${name}: ${out[name].requests} files, ${(out[name].bytes / 1e6).toFixed(2)} MB`);
  }
  const heavy = [...known].filter(([, bytes]) => bytes > 200_000).sort((a, b) => b[1] - a[1]);
  for (const [f, bytes] of heavy) o.say(`  heavy file: ${decodeURI(f)} ${(bytes / 1e6).toFixed(2)} MB`);
  play.journal.put("heavy", heavy);
  return out;
}
