// pnpm rehearsal:verify --state <dir> --target <url> [--bypass-file <file>] [--rehearse-local]
//
// Read-only. Compares the sealed election with the script, in the database (one READ ONLY transaction) and in the API's
// answers, and repeats the secrecy attacks and publication rules of tests/secrecy on it. Exit 0: everything holds. 1: a
// check failed. The attacks on the order of the ballots pass by chance too, and fail by chance in about 1 of 500 seals
// (tests/secrecy/sealed-data.test.ts): a single such failure without any other means "repeat the rehearsal", not a leak.
import fs from "node:fs";
import type { Client } from "pg";
import { findPerCandidateCounts } from "../../tests/contract/lib/per-candidate";
import { readXlsxRows } from "../../tests/e2e/support/xlsx";
import { ballotsFrom, linkProbe, orderJoin, rowLockJoin, timestampJoin, transactionJoin, voted, voterSideTables } from "../../tests/secrecy/lib/attacks";
import { accounted, isPublishable, reachable, same, unions, vectorsIn, type Vector, type Votes } from "../../tests/secrecy/lib/published";
import { scoreAttack, type Guess } from "../../tests/secrecy/lib/score";
import { expectedFacts, sealedFacts, survivors } from "../../tests/secrecy/lib/sealed";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { command, online, recordObjects, type Context, type Online } from "./lib/command";
import { assertOnlyOurs, storedReferences, withReader } from "./lib/db";
import { Browser, expectReply, uncached } from "./lib/http";
import { table } from "./lib/metrics";
import { operatorOf, type StationKey, type Voter } from "./lib/plan";
import { ADMIN } from "./lib/play";
import { describeSplit, EXAMPLES } from "./lib/splits";
import { isOwn, manifestOf } from "./lib/storage";

type Check = (name: string, ok: boolean, detail?: string) => void;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sum = (v: Votes) => Object.values(v).reduce((a, b) => a + b, 0);

command("verify", { values: ["target", "bypass-file"] }, (c) =>
  online(c, async (o) => {
    const { journal, plan } = c.pass;
    if (!journal.has("closed")) throw new RefusedError("the election is not closed yet: rehearsal:run --phases close");
    let failed = 0;
    let passed = 0;
    const check: Check = (name, ok, detail) => {
      if (ok) passed++;
      else failed++;
      console.log(`  ${ok ? "ok    " : "FAILED"} ${name}${detail && !ok ? `: ${detail.slice(0, 600)}` : ""}`);
    };
    const groups = await withReader(c, async (db) => {
      await assertOnlyOurs(db, plan, journal);
      c.say("the votes, against the script");
      await tallies(c, db, check);
      c.say("who voted, against the script");
      await turnout(c, db, check);
      c.say("secrecy of the stored data");
      await secrecy(c, db, check);
      const stored = await storedGroupVotes(c, db);
      await storage(c, db, check);
      return stored;
    });
    c.say("published data");
    await publication(o, groups, check);
    exported(c, check);
    console.log("\nOther ways 200 votes could be spread, by the same rule:\n");
    for (const s of EXAMPLES) console.log(`${describeSplit(s)}\n`);
    c.say(`${passed} checks passed, ${failed} FAILED`);
    return failed === 0 ? 0 : 1;
  }),
);

const id = (c: Context) => c.pass.journal.need<number>("election");
const tpsOf = (c: Context, v: Pick<Voter, "channel">) => (v.channel === "ONLINE" || v.channel === null ? null : c.pass.journal.need<number>(`station:${v.channel}`));
const leafOf = (tps: number | null) => (tps === null ? "ONLINE" : `TPS:${tps}`);
const candidateOf = (c: Context, n: number) => c.pass.journal.need<number>(`candidate:${n}`);

/** Votes per place and candidate, as the script has them. */
function scripted(c: Context): Record<string, Votes> {
  const out: Record<string, Votes> = {};
  for (const v of c.pass.plan.voters) {
    if (v.candidate === null) continue;
    const cell = (out[leafOf(tpsOf(c, v))] ??= Object.fromEntries(c.pass.plan.candidates.map((x) => [candidateOf(c, x.number), 0])));
    cell[candidateOf(c, v.candidate)]++;
  }
  return out;
}

async function tallies(c: Context, db: Client, check: Check): Promise<void> {
  const rows = (
    await db.query("SELECT CASE WHEN tps_id IS NULL THEN channel::text ELSE channel::text || ':' || tps_id END AS leaf, candidate_id::int AS k, count(*)::int AS n FROM votes WHERE election_id = $1 GROUP BY 1, 2", [id(c)])
  ).rows as { leaf: string; k: number; n: number }[];
  const want = scripted(c);
  const have: Record<string, Votes> = {};
  for (const r of rows) (have[r.leaf] ??= {})[r.k] = r.n;
  for (const leaf of new Set([...Object.keys(want), ...Object.keys(have)])) {
    check(`votes per candidate at ${nameOf(c, leaf)}`, same(want[leaf] ?? {}, have[leaf] ?? {}), `script ${JSON.stringify(want[leaf])}, database ${JSON.stringify(have[leaf])}`);
  }
  const total = (t: Record<string, Votes>) => Object.values(t).reduce<Votes>((n, v) => ({ ...n, ...Object.fromEntries(Object.entries(v).map(([k, x]) => [k, (n[k] ?? 0) + x])) }), {});
  check("votes per candidate in total", same(total(want), total(have)), `script ${JSON.stringify(total(want))}, database ${JSON.stringify(total(have))}`);
}

const nameOf = (c: Context, leaf: string) => (leaf === "ONLINE" ? "Online" : (c.pass.plan.stations.find((s) => leaf === `TPS:${c.pass.journal.get(`station:${s.key}`)}`)?.name ?? leaf));

async function turnout(c: Context, db: Client, check: Check): Promise<void> {
  const { voters } = c.pass.plan;
  const rows = (
    await db.query(
      `SELECT v.nim, s.has_voted, s.voting_method::text AS method, s.tps_id::int AS tps, s.is_eligible, s.digital_signature_path IS NOT NULL AS signed, ev.voted_at IS NOT NULL AS marked
         FROM voter_status s JOIN voters v ON v.id = s.voter_id JOIN election_voters ev ON ev.election_id = s.election_id AND ev.voter_id = s.voter_id WHERE s.election_id = $1`,
      [id(c)],
    )
  ).rows as { nim: string; has_voted: boolean; method: string | null; tps: number | null; is_eligible: boolean; signed: boolean; marked: boolean }[];
  const by = new Map(rows.map((r) => [r.nim, r]));
  const wrong = voters.filter((v) => {
    const r = by.get(v.nim);
    const votes = v.candidate !== null;
    return !r || r.has_voted !== votes || r.marked !== votes || r.method !== (votes ? (v.channel === "ONLINE" ? "ONLINE" : "TPS") : null) || r.tps !== tpsOf(c, v) || r.signed !== (v.channel === "ONLINE") || r.is_eligible !== (v.absent !== "blacklisted");
  });
  check(`each of the ${voters.length} voters has voted, or not, where and how the script says`, rows.length === voters.length && wrong.length === 0, `${rows.length} on the roll; wrong: ${wrong.map((v) => v.nim).slice(0, 10).join(", ")}`);
  const n = (await db.query("SELECT (SELECT count(*)::int FROM votes) AS all_votes, (SELECT count(*)::int FROM votes WHERE election_id = $1) AS votes, (SELECT count(*)::int FROM voter_status WHERE election_id = $1 AND has_voted) AS voters", [id(c)])).rows[0];
  const expected = voters.filter((v) => v.candidate !== null).length;
  check("one vote per voter who voted, and no other vote", n.votes === expected && n.voters === expected && n.all_votes === expected, JSON.stringify({ ...n, expected }));

  const visits = (await db.query("SELECT v.nim, t.status::text AS status, t.tps_id::int AS tps FROM tps_checkins t JOIN voters v ON v.id = t.voter_id WHERE t.election_id = $1", [id(c)])).rows as { nim: string; status: string; tps: number }[];
  const used = visits.filter((x) => x.status === "USED").map((x) => `${x.nim} ${x.tps}`).sort();
  check("one used check-in per station vote, at that station", equal(used, voters.filter((v) => v.candidate !== null && v.channel !== "ONLINE").map((v) => `${v.nim} ${tpsOf(c, v)}`).sort()));
  check("no check-in is left open", !visits.some((x) => ["PENDING", "APPROVED"].includes(x.status)));
  const has = (v: Voter, status: string) => visits.some((x) => x.nim === v.nim && x.status === status);
  const kinds: [string, (v: Voter) => boolean, string][] = [
    ["rejected", (v) => v.visit === "rejected-first", "REJECTED"], ["cancelled by the voter", (v) => v.visit === "cancelled-first", "CANCELLED"],
    ["withdrawn by the operator", (v) => v.visit === "withdrawn-first", "CANCELLED"], ["ended by an online vote", (v) => v.switches, "CANCELLED"],
    ["ended by the blacklist", (v) => v.absent === "blacklisted", "CANCELLED"], ["expired at closing", (v) => v.absent === "pending-at-close" || v.absent === "approved-at-close", "EXPIRED"],
  ];
  for (const [name, who, status] of kinds) check(`check-ins ${name} are stored as ${status}`, voters.filter(who).length > 0 && voters.filter(who).every((v) => has(v, status)));
}

async function secrecy(c: Context, db: Client, check: Check): Promise<void> {
  const e = id(c);
  const facts = await sealedFacts(db, e);
  check("(a), (b) all ballots written by one transaction, with one time and new ids and tokens", equal(facts, expectedFacts(facts.voted)), JSON.stringify(facts));
  const before = c.pass.journal.need<string[]>("ballots-before");
  check(`(c) none of the ${before.length / 2} ballots of before the seal can be recognised`, before.length === 2 * facts.n && (await survivors(db, e, new Set(before))).length === 0);
  const heap = (await db.query("SELECT last_vacuum, last_autovacuum, n_dead_tup::int AS dead FROM pg_stat_all_tables WHERE relid = 'votes'::regclass")).rows[0] as { last_vacuum: Date | null; last_autovacuum: Date | null; dead: number };
  const vacuumed = [heap.last_vacuum, heap.last_autovacuum].filter((d) => d !== null).sort((a, b) => b.getTime() - a.getTime())[0];
  c.say(`  table votes: last vacuum ${vacuumed ? `${vacuumed.toISOString()}${heap.last_vacuum === vacuumed ? "" : " (automatic)"}` : "NEVER"}, ${heap.dead} dead rows${!vacuumed || heap.dead > 0 ? ": rows of before the seal may still be on disk" : ""}`);
  const links = await linkProbe(db, e);
  check("no value of a ballot appears on a voter's side", links.length === 0, JSON.stringify(links.map((l) => `${l.column} ${l.table}.${l.voterColumn}`)));

  const audit = (
    await db.query(
      `SELECT action, count(*)::int AS n FROM admin_audit_log
        WHERE entity_type <> 'candidate' AND (metadata::text ~* 'candidate|kandidat|calon' OR EXISTS (SELECT 1 FROM candidates k WHERE strpos(metadata::text, k.name) > 0)) GROUP BY 1`,
    )
  ).rows;
  check("no audit row about a voter, a vote or a visit mentions a candidate", audit.length === 0, JSON.stringify(audit));
  const byVoters = (await db.query("SELECT count(*)::int AS n FROM admin_audit_log l JOIN user_accounts a ON a.id = l.actor_account_id WHERE l.entity_type = 'candidate' AND a.role::text NOT IN ('ADMIN', 'SUPER_ADMIN')")).rows[0].n;
  check("only administrators appear in audit rows about candidates", byVoters === 0);

  const nims = new Map((await db.query("SELECT id::int, nim FROM voters")).rows.map((r) => [r.nim as string, r.id as number]));
  const truth = new Map(c.pass.plan.voters.filter((v) => v.candidate !== null).map((v) => [nims.get(v.nim)!, candidateOf(c, v.candidate!)]));
  const groups = Object.fromEntries((await db.query("SELECT leaf_key, group_key FROM published_groups WHERE election_id = $1", [e])).rows.map((r) => [r.leaf_key, r.group_key]));
  const ballots = ballotsFrom(truth, await voted(db, e), groups);
  const attacks: [string, Guess][] = [["time of the ballot", await timestampJoin(db, e)], ["row locks", await rowLockJoin(db, e)]];
  for (const column of ["ctid", "id", "token_hash"] as const) attacks.push([`order of ${column}`, await orderJoin(column)(db, e)]);
  for (let i = 0; i < 3; i++) attacks.push([`order of ctid, part ${i + 1} of 3`, await orderJoin("ctid", [i / 3, (i + 1) / 3])(db, e)]);
  for (const t of await voterSideTables(db)) if (t.voterColumn) attacks.push([`transaction of ${t.table}`, await transactionJoin(t.table, t.voterColumn)(db, e)]);
  let few = 0;
  for (const [name, guess] of attacks) {
    const s = scoreAttack(ballots, guess, c.pass.plan.candidates.length);
    if (s.verdict === "inconclusive") few++;
    check(`attack by ${name} knows no more than the results`, s.verdict !== "exceeds", JSON.stringify(s));
  }
  if (few > 0) c.say(`  ${few} of ${attacks.length} attacks name too few voters to be judged; the exact checks above cover them`);
}

/** Independently of the app: the votes of each stored group. */
async function storedGroupVotes(c: Context, db: Client): Promise<{ key: string; leaves: string[]; votes: Votes }[]> {
  const rows = (
    await db.query(
      `SELECT g.group_key AS g, g.leaf_key AS leaf, v.candidate_id::int AS k, count(v.id)::int AS n FROM published_groups g
         LEFT JOIN votes v ON v.election_id = g.election_id AND g.leaf_key = CASE WHEN v.tps_id IS NULL THEN 'ONLINE' ELSE 'TPS:' || v.tps_id END
        WHERE g.election_id = $1 GROUP BY 1, 2, 3`,
      [id(c)],
    )
  ).rows as { g: string; leaf: string; k: number | null; n: number }[];
  return [...Map.groupBy(rows, (r) => r.g)].map(([key, own]) => {
    const votes: Votes = Object.fromEntries(c.pass.plan.candidates.map((x) => [candidateOf(c, x.number), 0]));
    for (const r of own) if (r.k !== null) votes[r.k] = (votes[r.k] ?? 0) + r.n;
    return { key, leaves: [...new Set(own.map((r) => r.leaf))], votes };
  });
}

async function publication(o: Online, groups: { key: string; leaves: string[]; votes: Votes }[], check: Check): Promise<void> {
  const { plan, journal } = o.pass;
  const e = id(o);
  const browser = (who: string | null) => new Browser(o.wire, "verify", who ? journal.need<Record<string, string>>(`cookies:${who}`) : undefined, who ? (jar) => journal.put(`cookies:${who}`, jar) : undefined);
  const roles: [string, Browser][] = [["public", browser(null)], ["voter", browser(plan.voters.find((v) => v.channel === "ONLINE")!.nim)], ["operator", browser(operatorOf("C"))], ["admin", browser(ADMIN)]];
  const bodies = new Set<string>();
  const vectors: Vector[] = [];
  let unexplained = 0;
  let cached = 0;
  const read = async (role: string, b: Browser, path: string) => {
    // A query of its own, or the CDN would give everybody the answer of the first read for ten seconds.
    const reply = expectReply(`${role} ${path}`, await b.get(uncached(path)), 200);
    if (["HIT", "STALE"].includes(String(reply.headers["x-vercel-cache"]))) cached++;
    const found = vectorsIn(reply.json(), `${role} ${path}`);
    if (findPerCandidateCounts(reply.json()).length !== accounted(found)) unexplained++;
    vectors.push(...found);
    return reply;
  };
  for (const [role, b] of [...roles, ...roles]) bodies.add((await read(role, b, `/elections/${e}/results`)).body.toString("utf8"));
  check("the results are the same for everybody and on every read, each computed by the app", bodies.size === 1 && cached === 0, `${bodies.size} different answers, ${cached} from the CDN`);
  for (const [role, b] of roles) await read(role, b, `/elections/${e}/candidates`);
  const admin = roles[3][1];
  await read("admin", admin, `/admin/monitoring/live-count/${e}`);
  await read("admin", admin, `/admin/elections/${e}/candidates`);
  for (const x of plan.candidates) await read("admin", admin, `/admin/elections/${e}/candidates/${candidateOf(o, x.number)}`);
  await read("admin", admin, `/admin/elections/${e}/summary`);

  const cells = groups.map((g) => g.votes);
  const allowed = unions(cells);
  const wrong = vectors.filter((v) => !isPublishable(v, allowed));
  check(`all ${vectors.length} sets of numbers per candidate in the answers are sums of whole published groups`, wrong.length === 0 && unexplained === 0, `${wrong.map((v) => `${v.where} ${JSON.stringify(v.votes)}`).slice(0, 3).join("; ")}; ${unexplained} unexplained`);
  const small = groups.filter((g) => sum(g.votes) < 5);
  check("no published group is under five votes", small.length === 0, small.map((g) => g.leaves.join("+")).join(", "));
  if (wrong.length === 0) check("no subtraction of published numbers gives a group under five", reachable(cells, vectors).totals.every((n) => n >= 5));

  type Results = { state: string; total_votes: number; candidates: { candidate_id: number; votes: number }[]; groups: { leaves: { tps_id: number | null }[]; total_votes: number }[]; channels: { channel: string; total_votes: number }[] | null };
  const r = JSON.parse([...bodies][0]).data as Results;
  if (r.state !== "PUBLISHED") return check("the results are published", false, r.state);
  const want = scripted(o);
  const total = Object.values(want).reduce((n, v) => n + sum(v), 0);
  const overall: Votes = {};
  for (const v of Object.values(want)) for (const [k, n] of Object.entries(v)) overall[k] = (overall[k] ?? 0) + n;
  check("the public results equal the script", r.total_votes === total && same(overall, Object.fromEntries(r.candidates.map((x) => [x.candidate_id, x.votes]))), JSON.stringify(r.candidates));
  const alone = new Set(r.groups.filter((g) => g.leaves.length === 1).map((g) => leafOf(g.leaves[0].tps_id)));
  const tiny = Object.entries(want).filter(([, v]) => sum(v) < 5).map(([leaf]) => leaf);
  check(`the very small station (${tiny.map((l) => nameOf(o, l)).join(", ")}) is not published by itself`, tiny.length > 0 && tiny.every((l) => !alone.has(l)));
  const text = [...bodies][0];
  const faculties = [...Map.groupBy(plan.voters, (v) => v.faculty)].map(([name, v]) => [name, v.filter((x) => x.candidate !== null).length] as const);
  check("no faculty, cohort or voter type appears in the results", !faculties.some(([f]) => text.includes(f)) && !/faculty|cohort|voter_type/.test(text));

  console.log("\nWhat this rehearsal's results show and hide:\n");
  const rows = r.groups.flatMap((g) => g.leaves.map((l) => {
    const leaf = leafOf(l.tps_id);
    return [nameOf(o, leaf), String(sum(want[leaf] ?? {})), g.leaves.length === 1 ? "by itself" : `only together: ${g.leaves.map((x) => nameOf(o, leafOf(x.tps_id))).join(" + ")} (${g.total_votes})`];
  }));
  console.log(table([["place", "votes", "votes per candidate are published"], ...rows]));
  console.log(r.channels ? `Totals per channel are published: ${r.channels.map((x) => `${x.channel} ${x.total_votes}`).join(", ")}.` : "Totals per channel are HIDDEN: a group mixes online and station votes.");
  console.log(`Never published, whatever the size: faculties (${faculties.map(([f, n]) => `${f} ${n}`).join(", ")}), programmes, cohorts, voter types.\n`);
}

async function storage(c: Context, db: Client, check: Check): Promise<void> {
  const refs = await storedReferences(db);
  const objects = await recordObjects(c);
  const named = new Set(refs.map((r) => `${r.bucket}/${r.path}`));
  const there = new Set(objects.map((o) => `${o.role}/${o.path}`));
  const signed = c.pass.plan.voters.filter((v) => v.channel === "ONLINE").length;
  // A signature sent twice because its answer was lost may have been stored twice, once without its row.
  const again = c.pass.journal.under("signed-again:").length;
  const left = objects.filter((o) => !named.has(`${o.role}/${o.path}`));
  const explained = left.length <= again && left.every((o) => o.role === "signatures" && isOwn(o, manifestOf(c.pass.journal)));
  if (left.length > 0 && explained) c.say(`  ${left.length} signature(s) stored without a row, after ${again} interrupted upload(s); clean-storage removes them`);
  check(`stored files match the rows: ${c.pass.plan.candidates.length} photos, ${signed} signatures, no unexplained leftover`, refs.length === c.pass.plan.candidates.length + signed && [...named].every((x) => there.has(x)) && explained,
    `missing: ${[...named].filter((x) => !there.has(x)).slice(0, 5).join(", ") || "none"}; without a row: ${[...there].filter((x) => !named.has(x)).slice(0, 5).join(", ") || "none"}`);
  const bytes = (role: string) => objects.filter((o) => o.role === role).reduce((n, o) => n + o.bytes, 0);
  c.pass.journal.put("storage", { signatures: signed, signatureBytes: bytes("signatures"), mediaBytes: bytes("media") });
}

function exported(c: Context, check: Check): void {
  const names = c.pass.plan.candidates.map((x) => x.name);
  const files = ["roll.xlsx", ...(["A", "B", "C"] as StationKey[]).map((k) => `signatures-${k}.xlsx`)];
  const sheets = files.map((f) => (fs.existsSync(c.pass.file(f)) ? readXlsxRows(fs.readFileSync(c.pass.file(f))) : null));
  check("every export was made and none names a candidate", sheets.every((s) => s !== null && !names.some((n) => JSON.stringify(s).includes(n))));
  const roll = sheets[0] ?? [];
  const [nim, has] = [roll[0]?.indexOf("NIM") ?? -1, roll[0]?.indexOf("Sudah Memilih") ?? -1];
  const wrong = c.pass.plan.voters.filter((v) => roll.find((r) => r[nim] === v.nim)?.[has] !== (v.candidate === null ? "Belum" : "Sudah"));
  check("the exported roll says who voted as the script does", nim >= 0 && has >= 0 && wrong.length === 0, wrong.map((v) => v.nim).slice(0, 5).join(", "));
}
