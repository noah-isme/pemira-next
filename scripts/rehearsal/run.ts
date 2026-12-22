// pnpm rehearsal:run --state <dir> --target <url> [--phases vote|close|all|<name,...>] [--apply]
//                    [--bypass-file <file>] [--admin-password-file <file>] [--auth-per-minute <n>] [--rehearse-local]
//
// Plays the made-up election through the app's HTTP API. Without --apply it only says what it would do, after checking
// the target, the database and the buckets. Every finished step is in the journal, so the same command goes on where
// an interrupted one stopped. `vote` is everything before the end of voting, `close` the rest; rehearsal:load fits between.
import fs from "node:fs";
import { findPerCandidateCounts } from "../../tests/contract/lib/per-candidate";
import { readXlsxRows } from "../../tests/e2e/support/xlsx";
import { ballotIdentities } from "../../tests/secrecy/lib/sealed";
import { RefusedError } from "../db/lib/remote-cli.mjs";
import { assertClean, command, online, recordingObjects, text, wholeNumber, type Online } from "./lib/command";
import { hasElection, withReader } from "./lib/db";
import { readSecretFile, writeJson } from "./lib/files";
import { expectReply, NoAnswerError, pool, sleep, type Reply } from "./lib/http";
import { ELECTION_NAME, keyOf, operatorOf, passwordOf, takesPart, type StationKey, type Voter } from "./lib/plan";
import { FAR_AHEAD_MS, ORDER, PARTS, schedule, skipped, type Phase } from "./lib/phases";
import { ADMIN, Play } from "./lib/play";
import { record } from "./lib/storage";

type Stage = Online & { play: Play };
const E = (s: Stage) => `/admin/elections/${s.pass.journal.need<number>("election")}`;
const by = (s: Stage, f: (v: Voter) => boolean) => s.pass.plan.voters.filter(f);

// ------------------------------------------------------------------------------------------ before voting

async function setup(s: Stage): Promise<void> {
  const { plan, journal } = s.pass;
  await s.play.ensureSignedIn(ADMIN);
  const { admin } = s.play;

  const id = await journal.once("election", async () => {
    const there = expectReply("elections", await admin.get("/admin/elections"), 200).json<{ items: { id: number; slug: string }[] }>().items;
    const found = there.find((e) => e.slug === plan.slug);
    if (found) return found.id;
    if (there.length > 0) throw new RefusedError(`the deployment has ${there.length} election(s) the configured database does not: they use different databases. Nothing was written`);
    const made = await admin.post("/admin/elections", { year: new Date().getFullYear(), name: ELECTION_NAME, slug: plan.slug, online_enabled: true, tps_enabled: true });
    return expectReply("new election", made, 201).json<{ id: number }>().id;
  });
  // assertClean has looked at the database of this machine's configuration; the deployment may be using another one.
  await journal.once("same-database", async () => {
    if (await withReader(s, (db) => hasElection(db, id, plan.slug))) return true;
    throw new RefusedError(`the deployment made election ${id} (${plan.slug}), but the configured database does not have it: they use different databases. Nothing else was changed; delete that election there`);
  });
  if (id !== 1) s.say(`note: the election has id ${id}; a build with NEXT_PUBLIC_ELECTION_ID=1 opens with another one on its public pages`);
  const e = `/admin/elections/${id}`;
  await journal.once("mode", async () => {
    // Each simulated device of rehearsal:load is one more session; beyond the limit the app ends the oldest, which this run uses.
    const mode = { online_enabled: true, tps_enabled: true, online_settings: { max_sessions_per_voter: 20 }, tps_settings: { require_checkin: true, max_tps: 3 } };
    return expectReply("mode", await admin.put(`${e}/settings/mode`, mode), 200).status;
  });
  await journal.once("active", async () => expectReply("active election", await admin.put("/admin/settings/active-election", { election_id: id }), 200).status);
  await journal.once("phases", async () => expectReply("schedule", await admin.put(`${e}/phases`, { phases: schedule(Date.now() + FAR_AHEAD_MS) }), 200).status);

  for (const c of plan.candidates) {
    const cid = await journal.once(`candidate:${c.number}`, async () => {
      const list = expectReply("candidates", await admin.get(`${e}/candidates?limit=50`), 200).json<{ items: { id: number; number: number }[] | null }>().items ?? [];
      const known = list.find((x) => x.number === c.number);
      return known?.id ?? expectReply("new candidate", await admin.post(`${e}/candidates`, { ...c, status: "DRAFT" }), 201).json<{ id: number }>().id;
    });
    await journal.once(`photo:${c.number}`, async () => {
      const file = { name: `calon-${c.number}.png`, type: "image/png", data: fs.readFileSync(s.pass.file(`calon-${c.number}.png`)) };
      const { url } = expectReply("photo", await admin.upload(`/admin/candidates/${cid}/media/profile`, file), 200).json<{ url: string }>();
      const path = url.slice(url.indexOf("candidates/"));
      record(journal, { role: "media", path });
      return path;
    });
    await journal.once(`published:${c.number}`, async () => expectReply("publish candidate", await admin.post(`${e}/candidates/${cid}/publish`), 200).status);
  }

  for (const st of plan.stations) {
    const tps = await journal.once(`station:${st.key}`, async () => {
      const list = expectReply("stations", await admin.get(`/admin/tps?election_id=${id}`), 200).json<{ items: { id: number; code: string }[] }>().items;
      const known = list.find((x) => x.code === st.code);
      const input = { election_id: id, code: st.code, name: st.name, location: st.location, capacity: 100, open_time: "08:00", close_time: "17:00", is_active: true };
      return known?.id ?? expectReply("new station", await admin.post("/admin/tps", input), 201).json<{ id: number }>().id;
    });
    await journal.once(`operator:${st.key}`, async () => {
      const username = operatorOf(st.key);
      const reply = await admin.post(`${e}/tps/${tps}/operators`, { username, password: passwordOf(plan, username), name: `Petugas Uji ${st.key}`, email: "" }, { hash: true });
      return expectReply("new operator", reply, [201, ...(reply.code === "OPERATOR_EXISTS" ? [409] : [])]).status;
    });
    const poster = async () => {
      expectReply("new station QR", await admin.post(`/admin/tps/${tps}/qr/rotate`), 200);
      return expectReply("station QR", await admin.get(`/admin/tps/${tps}/qr/print`), 200).json<{ qr_payload: string }>().qr_payload;
    };
    await journal.once(`old-poster:${st.key}`, poster); // printed once, then replaced: the first one must stop working
    await journal.once(`poster:${st.key}`, poster);
  }
}

async function roll(s: Stage): Promise<void> {
  const { journal } = s.pass;
  const { admin } = s.play;
  const e = E(s);
  const csv = fs.readFileSync(s.pass.file("roll.csv"));
  const expected = by(s, (v) => !v.late).length;
  await journal.once("imported", async () => {
    const preview = (path: string) => admin.post(`${e}/voters/import/preview`, { path }, { timeoutMs: 120_000, repeatable: true });
    let path = journal.get<string>("upload");
    let seen: Reply | null = path ? await preview(path) : null;
    if (!seen || seen.status !== 200) {
      const target = expectReply("upload address", await admin.post(`${e}/voters/import/upload-url`), 201).data<{ path: string; upload_url: string; content_type: string }>();
      if (new URL(target.upload_url).origin !== new URL(s.env.SUPABASE_URL ?? "").origin) throw new Error("the upload address is not the configured Storage");
      path = journal.put("upload", target.path);
      record(journal, { role: "imports", path });
      expectReply("upload of the roll", await admin.signedPut(target.upload_url, target.content_type, csv), 200);
      seen = await preview(path);
    }
    const report = expectReply("import preview", seen, 200).data<{ content_hash: string; summary: Record<string, number>; warnings: { unknown_faculties: string[] } }>();
    const { new_voters, unchanged_voters, rejected_rows } = report.summary;
    if (rejected_rows !== 0 || new_voters + unchanged_voters !== expected) throw new Error(`unexpected import preview: ${JSON.stringify(report.summary)}`);
    if (report.warnings.unknown_faculties.length > 0) s.say(`note: the database has no faculty called ${report.warnings.unknown_faculties.join(", ")}: these voters get no faculty code`);
    expectReply("import", await admin.post(`${e}/voters/import/commit`, { path, content_hash: report.content_hash }, { timeoutMs: 120_000 }), 200);
    return report.summary;
  });

  // Added to the roll after the import and, in the next phase, after the codes: they stand at a station without one.
  await journal.once("roll-ids", async () => {
    const items: { nim: string; election_voter_id: number; voter_id: number }[] = [];
    for (let page = 1; ; page++) {
      const got = expectReply("roll", await admin.get(`${e}/voters?limit=100&page=${page}`), 200).data<{ items: typeof items | null; total_pages: number }>();
      items.push(...(got.items ?? []));
      if (page >= got.total_pages) break;
    }
    const nims = new Set(items.map((i) => i.nim));
    if (nims.size !== items.length || by(s, (v) => !v.late).some((v) => !nims.has(v.nim))) throw new Error(`the roll holds ${items.length} voters, not the ${expected} imported ones`);
    for (const i of items) {
      journal.put(`enrolment:${i.nim}`, i.election_voter_id);
      journal.put(`voter:${i.nim}`, i.voter_id);
    }
    return items.length;
  });

  // Online voters whose signatures the committee wants on one sheet: a station is the only group there is without faculty codes.
  await pool(onOneSheet(s.pass.plan.voters), 5, async (v) => {
    await journal.once(`sheet:${v.nim}`, async () => expectReply("preferred station", await admin.patch(`${e}/voters/${journal.need<number>(`enrolment:${v.nim}`)}`, { tps_id: s.play.tpsId("A") }), 200).status);
  });
}
const onOneSheet = (voters: readonly Voter[]) => voters.filter((v) => v.channel === "ONLINE").slice(0, 40);

async function codes(s: Stage): Promise<void> {
  const { journal } = s.pass;
  const { admin } = s.play;
  const e = E(s);
  await journal.once("codes", async () => {
    type Batch = { batch_id: string; live: number };
    // Codes are shown once. A batch that is live but not in the journal is lost: revoke it, as docs/tps-flow.md 7 says.
    const lost = expectReply("batches", await admin.get(`${e}/voters/activation-codes`), 200).data<{ items: Batch[] }>().items.filter((b) => b.live > 0);
    for (const b of lost) {
      s.say(`a batch of ${b.live} codes was issued and its answer lost; revoking it`);
      expectReply("revoke", await admin.post(`${e}/voters/activation-codes/revoke`, { batch_id: b.batch_id, confirm_count: b.live }), 200);
    }
    const issued = expectReply("codes", await admin.post(`${e}/voters/activation-codes`, {}, { timeoutMs: 120_000 }), 201).data<{ codes: { identifier: string; code: string }[] }>();
    return Object.fromEntries(issued.codes.map((c) => [c.identifier, c.code]));
  });
  for (const v of by(s, (x) => x.late)) {
    await journal.once(`enrolled:${v.nim}`, async () => {
      const row = { nim: v.nim, name: v.name, voter_type: v.type, faculty_name: v.faculty, study_program_name: v.program, cohort_year: v.cohort, voting_method: "TPS" };
      const added = expectReply("late voter", await admin.post(`${e}/voters`, row, { repeatable: true }), 200).data<{ voter_id: number; election_voter_id: number }>();
      journal.put(`enrolment:${v.nim}`, added.election_voter_id);
      return journal.put(`voter:${v.nim}`, added.voter_id);
    });
  }
}

/** Voting opens by its schedule, on the first request after the start. Nobody presses "Buka Voting Sekarang". */
async function open(s: Stage): Promise<void> {
  const { play } = s;
  const { journal } = s.pass;
  const early = by(s, (v) => v.absent === "signed-in-only")[0];
  const firstBallot = by(s, (v) => v.wave === "first" && !v.switches)[0];
  await account(s, early);
  await account(s, firstBallot);
  const status = async () => expectReply("current election", await play.voter(early).get("/elections/current"), 200).json<{ status: string }>().status;
  // Set again: days may have passed since `setup`. Without a vote, a later start also takes back an opening by the clock.
  if (!journal.has("check:a ballot before voting opens is refused")) {
    expectReply("schedule", await play.admin.put(`${E(s)}/phases`, { phases: schedule(Date.now() + FAR_AHEAD_MS) }), 200);
  }
  await check(s, "a ballot before voting opens is refused", () => play.castOnline(early), 400, "ELECTION_NOT_OPEN");
  await journal.once("scheduled", async () => {
    if ((await status()) === "VOTING_OPEN") return "before"; // set by a run whose answer was lost
    const start = Date.now() + OPENS_IN_MS;
    expectReply("schedule", await play.admin.put(`${E(s)}/phases`, { phases: schedule(start) }), 200);
    return new Date(start).toISOString();
  });
  await check(s, "voting opens by itself at its scheduled start", async () => {
    const from = performance.now();
    while ((await status()) !== "VOTING_OPEN" && performance.now() - from < OPENS_IN_MS + 45_000) await sleep(2000);
    return play.voter(early).get("/elections/current");
  }, 200, undefined, (r) => {
    const now = r.json<{ status: string }>().status;
    return now === "VOTING_OPEN" ? null : `the election is ${now}`;
  });
  await play.voteOnline(firstBallot);
  s.say("  ok: the first ballot after the opening is accepted");
  await check(s, "opening by hand then answers that voting is open", () => play.admin.post(`${E(s)}/actions/open-voting`), 400, "ELECTION_ALREADY_OPENED");
}
const OPENS_IN_MS = 15_000;

async function account(s: Stage, v: Voter): Promise<void> {
  await s.play.activate(v, s.pass.journal.need<Record<string, string>>("codes")[v.nim]);
  await s.play.ensureSignedIn(v.nim);
}

async function accounts(s: Stage): Promise<void> {
  const people = by(s, (v) => takesPart(v) && !v.late).filter((v) => !(s.pass.journal.has(`active:${v.nim}`) && s.play.voter(v).signedIn));
  if (people.length > 0) s.say(`${people.length} voters activate and sign in, 2 password hashes each`);
  let done = 0;
  await pool(people, 20, async (v) => {
    await account(s, v);
    if (++done % 25 === 0) s.say(`  ${done} of ${people.length}`);
  });
}

// ------------------------------------------------------------------------------------------ voting

async function onlineVotes(s: Stage): Promise<void> {
  const { play } = s;
  await pool(by(s, (v) => v.wave === "first" && v.switches), 2, async (v) => {
    if (s.pass.journal.has(`voted:${v.nim}`)) return;
    // Interrupted after the vote: the check-in was made and ended then, and another scan would be refused.
    if (!(await play.visitStatus(v)).voter.has_voted) expectReply(`${v.nim} checks in before voting online`, await play.scan(v, play.poster("A")), [200, 201]);
    await play.voteOnline(v);
    const { checkin } = await play.visitStatus(v);
    if (checkin?.status !== "CANCELLED") throw new Error(`${v.nim}: the check-in should be CANCELLED by the online vote, it is ${checkin?.status}`);
  });
  await pool(by(s, (v) => v.wave === "first"), 6, (v) => play.voteOnline(v));
}

/** The unusual visits first, so that an interrupted rehearsal has seen them. */
const firstVisits = (voters: readonly Voter[]) => [...voters].sort((a, b) => Number(a.visit === "scan") - Number(b.visit === "scan"));

async function stations(s: Stage): Promise<void> {
  for (const key of ["A", "B", "C"] as const) await s.play.ensureSignedIn(operatorOf(key));
  await Promise.all(
    (["A", "B", "C"] as const).map(async (key) => {
      const operator = s.play.operator(key);
      expectReply("panel", await operator.get("/tps-panel/assignments"), 200);
      expectReply("panel", await operator.get(`${s.play.panel(key)}/dashboard`), 200);
      await pool(firstVisits(by(s, (v) => v.channel === key)), 3, (v) => s.play.visit(v));
      expectReply("panel", await operator.get(`${s.play.panel(key)}/stats/timeline`), 200);
    }),
  );
}

type Result = { status: number; code: string };
/** Something that must be refused (or, with a 200, must change nothing). Runs once; the answer is in the journal. */
async function check(s: Stage, name: string, ask: () => Promise<Reply>, status: number | number[], code?: string, also?: (r: Reply) => string | null): Promise<void> {
  await s.pass.journal.once<Result>(`check:${name}`, async () => {
    const reply = expectReply(name, await ask(), status, code);
    const wrong = also?.(reply) ?? null;
    if (wrong) throw new Error(`${name}: ${wrong}`);
    s.say(`  ok: ${name} (${reply.status}${reply.code ? ` ${reply.code}` : ""})`);
    return { status: reply.status, code: reply.code };
  });
}
const noCounts = (r: Reply) => (findPerCandidateCounts(r.json()).length > 0 ? "the answer holds numbers per candidate" : null);

async function hostile(s: Stage): Promise<void> {
  const { play } = s;
  const { plan, journal } = s.pass;
  const e = E(s);
  const [idle, other] = by(s, (v) => v.absent === "signed-in-only");
  const voted = by(s, (v) => v.wave === "first" && !v.switches)[0];
  const atA = by(s, (v) => v.channel === "A")[0];
  const cast = (await play.castOnline(voted)).data<{ voted_at: string }>().voted_at;

  await check(s, "a second online ballot is refused", () => play.castOnline(voted, { key: keyOf(plan, "second") }), 409, "ALREADY_VOTED");
  await check(s, "the same key repeats the confirmation, also for another candidate", () => play.castOnline(voted, { candidate: play.candidateId((voted.candidate! % 3) + 1) }), 200, undefined, (r) =>
    r.data<{ voted_at: string }>().voted_at === cast ? null : "another confirmation than the first");
  await check(s, "a station ballot after an online one is refused", () => play.castAtStation(voted, keyOf(plan, "second")), 409, "ALREADY_VOTED");
  await check(s, "a check-in after voting is refused", () => play.scan(voted, play.poster("A")), 409, "ALREADY_VOTED");
  await check(s, "a second signature is refused", () => play.sign(voted), 409, "SIGNATURE_EXISTS");
  await check(s, "an online ballot after a station one is refused", () => play.castOnline(atA, { key: keyOf(plan, "second") }), 409, "ALREADY_VOTED");
  await check(s, "a ballot for no candidate is refused", () => play.castOnline(idle, { candidate: 999_999_999, key: keyOf(plan, "nobody") }), [400, 404], undefined);
  await check(s, "a ballot from another site is refused", () => play.castOnline(idle, { without: ["origin"] }), 403, "ORIGIN_NOT_ALLOWED");
  await check(s, "a ballot from a page that names no account is refused", () => play.castOnline(idle, { without: ["account"] }), 409, "ACCOUNT_MISMATCH");
  await check(s, "a ballot from a page of another account is refused", () => play.castOnline(idle, { headers: { "x-expected-account": play.voter(voted).account ?? "0" } }), 409, "ACCOUNT_MISMATCH");
  await check(s, "a ballot without a session is refused", () => play.castOnline(idle, { without: ["cookie"] }), 401);
  await check(s, "a voter may not read the roll", () => play.voter(idle).get(`${e}/voters`), 403);
  await check(s, "a voter may not close voting", () => play.voter(idle).post(`${e}/actions/close-voting`), 403);
  await check(s, "an operator may not read the roll", () => play.operator("A").get(`${e}/voters`), 403);
  await check(s, "a wrong password is refused", () => play.signIn(play.stranger(), idle.nim, "bukan-kata-sandinya"), 401);

  // The wrong station.
  if (!journal.has("check:a ballot before the approval is refused")) {
    const open = (await play.visitStatus(idle)).checkin;
    if (!open || open.status !== "PENDING") expectReply("check-in", await play.scan(idle, play.poster("A")), 201);
  }
  const waitingAt = async () => (await play.visitStatus(idle)).checkin!.id;
  await check(s, "a second check-in at another station is refused", () => play.scan(idle, play.poster("B")), 409, "CHECKIN_EXISTS");
  await check(s, "an operator may not act at another station", async () => play.operator("B").post(`${play.panel("A")}/checkins/${await waitingAt()}/approve`), 403, "TPS_ACCESS_DENIED");
  await check(s, "an operator does not find another station's check-in", async () => play.operator("B").post(`${play.panel("B")}/checkins/${await waitingAt()}/approve`), 404, "CHECKIN_NOT_FOUND");
  await check(s, "a ballot before the approval is refused", () => play.castAtStation(idle), 409, "CHECKIN_REQUIRED");
  const left = (await play.visitStatus(idle)).checkin;
  if (left?.status === "PENDING") expectReply("cancel", await play.cancelOwn(idle, left.id), 200);

  // QR codes.
  const payload = async () => expectReply("voter QR", await play.voter(other).get("/voters/me/tps/qr"), 200).data<{ payload: string }>().payload;
  await check(s, "a replaced poster is refused", () => play.scan(other, journal.need<string>("old-poster:C")), 400, "QR_REVOKED");
  await check(s, "a voter's QR in place of a poster is refused", async () => play.scan(other, await payload()), 400, "QR_WRONG_KIND");
  await check(s, "a replaced voter QR is refused", async () => {
    const old = await payload();
    expectReply("rotate", await play.voter(other).post("/voters/me/tps/qr/rotate"), 200);
    return play.operator("A").post(`${play.panel("A")}/checkin/scan`, { qr_payload: old });
  }, 400, "QR_INVALID");

  // A voter is blacklisted while waiting at a station.
  const bad = by(s, (v) => v.absent === "blacklisted")[0];
  const enrolment = journal.need<number>(`enrolment:${bad.nim}`);
  await journal.once("blacklisted", async () => {
    const status = await play.voter(bad).get("/voting/tps/status");
    if (status.status === 200 && status.data<{ voter: { eligible: boolean } }>().voter.eligible) {
      expectReply("check-in", await play.scan(bad, play.poster("B")), [200, 201]);
      const open = await play.waiting("B", bad);
      expectReply("blacklist", await play.admin.post(`${e}/voters/${enrolment}/blacklist`, { reason: "Uji daftar hitam gladi bersih" }), 200);
      const later = await play.act("B", open.id, "approve");
      if (later.status < 400) throw new Error("the check-in of a blacklisted voter could still be approved");
    }
    return true;
  });
  // `without`, even empty, keeps the browser from signing in again.
  await check(s, "a blacklisted voter cannot vote with the old session", () => play.castOnline(bad, { without: [] }), [401, 403]);
  await check(s, "a blacklisted voter cannot sign in", () => play.signIn(play.stranger(), bad.nim), [401, 403]);
  await check(s, "an operator cannot check a blacklisted voter in", () => play.operator("B").post(`${play.panel("B")}/checkin/manual`, { nim: bad.nim }), 403, "NOT_ELIGIBLE");

  // No number per candidate for anybody while voting is open.
  await check(s, "no results for the public while voting is open", () => play.stranger().get(`/elections/${play.electionId}/results`), 200, undefined, noCounts);
  await check(s, "no results for the admin while voting is open", () => play.admin.get(`/admin/monitoring/live-count/${play.electionId}`), 200, undefined, noCounts);
  await check(s, "no numbers in the admin's list of candidates", () => play.admin.get(`${e}/candidates`), 200, undefined, noCounts);
  await check(s, "no candidate in what the operator reads", () => play.operator("A").get(`${play.panel("A")}/checkins?status=ALL&limit=200`), 200, undefined, (r) =>
    plan.candidates.some((c) => r.body.includes(c.name)) ? "it names a candidate" : null);
}

/** The online votes that rehearsal:load has not sent. */
async function rest(s: Stage): Promise<void> {
  const left = by(s, (v) => v.wave === "load" && !s.pass.journal.has(`voted:${v.nim}`));
  s.say(`${left.length} online votes left`);
  await pool(left, 6, (v) => s.play.voteOnline(v));
}

// ------------------------------------------------------------------------------------------ after voting

async function close(s: Stage): Promise<void> {
  const { play } = s;
  const { journal } = s.pass;
  const e = E(s);
  const missing = by(s, (v) => v.candidate !== null && !journal.has(`voted:${v.nim}`));
  if (missing.length > 0) throw new RefusedError(`${missing.length} scripted votes are not cast yet: run the phases before "close" first`);
  if (!journal.has("closed")) {
    for (const v of by(s, (x) => x.absent === "pending-at-close" || x.absent === "approved-at-close")) {
      const state = await play.scan(v, play.poster("A"));
      if (state.code === "VOTING_CLOSED") break; // closed already, the answer was lost
      expectReply(`${v.nim} checks in`, state, [200, 201]);
      if (v.absent === "approved-at-close" && (await play.waiting("A", v)).status === "PENDING") expectReply("approve", await play.act("A", (await play.waiting("A", v)).id, "approve"), 200);
    }
    // What check (c) compares with: no ballot id or token of now may exist after the seal.
    if (!journal.has("ballots-before")) {
      journal.put("ballots-before", await withReader(s, (db) => ballotIdentities(db, play.electionId)));
    }
    let reply = await play.admin.post(`${e}/actions/close-voting`, undefined, { timeoutMs: 60_000, patienceMs: 120_000 }).catch((x) => {
      if (x instanceof NoAnswerError) return null;
      throw x;
    });
    if (!reply || ["ELECTION_ALREADY_CLOSED", "ELECTION_SEALED"].includes(reply.code)) reply = await play.admin.post(`${e}/actions/seal`, undefined, { timeoutMs: 60_000 });
    expectReply("close and seal", reply, 200);
    const seal = expectReply("seal", await play.admin.get(`${e}/seal`), 200).data<{ state: string }>();
    if (seal.state !== "SEALED") throw new Error(`the election is not sealed: ${seal.state}`);
    journal.put("closed", new Date().toISOString());
  }
  const [, , , last] = by(s, (v) => v.absent === "signed-in-only");
  const voted = by(s, (v) => v.wave === "first" && !v.switches)[0];
  await check(s, "a ballot after closing is refused", () => play.castOnline(last), 400, "ELECTION_NOT_OPEN");
  await check(s, "a station ballot after closing is refused", () => play.castAtStation(last), 409, "VOTING_CLOSED");
  await check(s, "an approved voter who did not vote in time is refused", () => play.castAtStation(by(s, (v) => v.absent === "approved-at-close")[0]), 409);
  await check(s, "a check-in after closing is refused", () => play.scan(last, play.poster("A")), 409, "VOTING_CLOSED");
  await check(s, "the confirmation can still be repeated after closing", () => play.castOnline(voted), 200);
  await check(s, "voting cannot be opened again", () => play.admin.post(`${e}/actions/open-voting`), 409, "ELECTION_SEALED");
  await check(s, "no import after closing", () => play.admin.post(`${e}/voters/import/upload-url`), 409, "VOTING_ENDED");
}

async function results(s: Stage): Promise<void> {
  const { play } = s;
  const path = `/elections/${play.electionId}/results`;
  await s.pass.journal.once("results", async () => {
    // The public answer may come from the CDN, at most 40 seconds old (publicShort).
    for (let i = 0; ; i++) {
      const reply = expectReply("results", await play.stranger().get(path), 200);
      if (reply.data<{ state: string }>().state === "PUBLISHED") {
        writeJson(s.pass.file("results.json"), reply.json());
        break;
      }
      if (i === 12) throw new Error(`the results are not published: ${reply.data<{ state: string }>().state}`);
      await sleep(5000);
    }
    writeJson(s.pass.file("live-count.json"), expectReply("live count", await play.admin.get(`/admin/monitoring/live-count/${play.electionId}`), 200).json());
    return true;
  });
}

async function exportsPhase(s: Stage): Promise<void> {
  const { play, pass } = s;
  const e = E(s);
  const names = pass.plan.candidates.map((c) => c.name);
  const save = (name: string, path: string, rows: number | null) =>
    pass.journal.once(`export:${name}`, async () => {
      const reply = expectReply(name, await play.admin.get(path, { timeoutMs: 280_000 }), 200);
      fs.writeFileSync(pass.file(name), reply.body, { mode: 0o600 });
      if (!name.endsWith(".xlsx")) return { bytes: reply.body.length };
      const sheet = readXlsxRows(reply.body);
      if (names.some((n) => JSON.stringify(sheet).includes(n))) throw new Error(`${name} names a candidate`);
      if (rows !== null && sheet.length !== rows + 1) throw new Error(`${name} has ${sheet.length - 1} rows, not ${rows}`);
      return { bytes: reply.body.length, rows: sheet.length - 1 };
    });
  await save("roll.xlsx", `${e}/voters/export`, pass.plan.voters.length);
  for (const key of ["A", "B", "C"] as StationKey[]) await save(`signatures-${key}.xlsx`, `${e}/voters/signatures/export?tps_id=${play.tpsId(key)}`, key === "A" ? onOneSheet(pass.plan.voters).length : 0);
  await save("signature.png", `${e}/voters/${pass.journal.need<number>(`enrolment:${by(s, (v) => v.wave === "first")[0].nim}`)}/signature`, null);
  await save("template.csv", `${e}/voters/import/template`, null);
}

const PHASES: Record<Phase, (s: Stage) => Promise<void>> = { setup, roll, codes, open, accounts, online: onlineVotes, stations, hostile, rest, close, results, exports: exportsPhase };

command("run", { flags: ["apply"], values: ["target", "phases", "bypass-file", "admin-password-file", "auth-per-minute"] }, (c) =>
  online(c, async (o) => {
    const wanted = text(c.opts, "phases") ?? "vote";
    const phases = PARTS[wanted] ?? (wanted.split(",") as Phase[]);
    const unknown = phases.filter((p) => !ORDER.includes(p));
    if (unknown.length > 0) throw new RefusedError(`unknown phase ${unknown.join(", ")}; phases: ${ORDER.join(", ")}, or vote, close, all`);
    const perMinute = wholeNumber(c.opts, "auth-per-minute", 28, 1, 6000);
    const { journal } = c.pass;
    const before = skipped(phases, (p) => journal.has(`phase:${p}`));
    if (before.length > 0) throw new RefusedError(`run first: ${before.join(", ")}`);
    const passwordFile = text(c.opts, "admin-password-file");
    const password = passwordFile ? readSecretFile(passwordFile, "admin-password-file") : null;
    if (!password && !journal.has(`cookies:${ADMIN}`)) throw new RefusedError(`--admin-password-file <file with the password of ${ADMIN}> is needed`);

    await assertClean(c);
    c.say("the database and the app's buckets hold nothing but this rehearsal's own data");
    const signIns = by({ ...o, play: undefined as unknown as Play }, (v) => takesPart(v)).filter((v) => !journal.has(`cookies:${v.nim}`)).length;
    if (c.opts.apply !== true) {
      c.say(`would run: ${phases.map((p) => (journal.has(`phase:${p}`) ? `${p} (done)` : p)).join(", ")}`);
      c.say(`${signIns} voters have no session yet: about ${Math.ceil((signIns * 2) / perMinute)} minutes at ${perMinute} password hashes a minute. Add --apply to do it`);
      return 0;
    }
    await sizes(o, "before");
    for (const p of phases) {
      if (journal.has(`phase:${p}`)) {
        c.say(`${p}: done already`);
        continue;
      }
      const started = performance.now();
      c.say(`${p} ...`);
      await recordingObjects(c, () => PHASES[p]({ ...o, play: new Play(c.pass.plan, journal, o.wire, password, perMinute, `run:${p}`) }));
      journal.put(`phase:${p}`, new Date().toISOString());
      c.say(`${p}: done in ${((performance.now() - started) / 1000).toFixed(0)} s`);
    }
    await sizes(o, "after");
    return 0;
  }),
);

/** Size of the database and of the voters' rows, for the projection of the report. */
async function sizes(o: Online, when: "before" | "after"): Promise<void> {
  if (when === "before" && o.pass.journal.has("size:before")) return;
  const bytes = await withReader(o, async (db) => (await db.query("SELECT pg_database_size(current_database())::float8 AS n")).rows[0].n as number);
  o.pass.journal.put(`size:${when}`, bytes);
}
