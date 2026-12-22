/**
 * Sealing, results gating and publication (plan step 23): when an election is sealed and by whom, what aborts a seal,
 * the stored groups, and what is published. The attacks on the sealed data are in tests/secrecy/sealed-data.test.ts,
 * the check over every endpoint in tests/integration/sweep/published-data.test.ts.
 */
process.env.CRON_SECRET = "integration-test-only-cron-secret";
process.env.DB_POOL_MAX = "24";
process.env.DB_ACQUIRE_TIMEOUT_MS = "20000";
process.env.DB_QUERY_TIMEOUT_MS = "3000";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { TARGET_SEED } from "../../contract/seed/target";
import { interleave, type Operation } from "../support/concurrency";
import { connect, testDb } from "../support/db";
import { dispatch } from "../support/dispatch";
import { audits, ballotRows, makeElection, spread, storedGroups, tamper, type Fixture } from "../support/results";
import { loadTargetSeed } from "../support/seed";
import { sessionCookie } from "../support/session";
import { api, checkin, enrolMany, key, tally, total } from "../support/voting";

const { query, withTx } = await import("@/server/db");
const { withClock } = await import("@/server/clock");
const { closeVoting, closeVotingInTx } = await import("@/server/election/admin");
const { castOnline, castOnlineInTx } = await import("@/server/voting/cast");
const { castKeyHash } = await import("@/server/voting/http");
const { votingIsOpen } = await import("@/server/voting/window");
const { sealByAdmin, sealDueElections } = await import("@/server/results/seal");

const MINUTE = 60_000;
const ADMIN = TARGET_SEED.accounts.ADMIN.id;
let admin: string;

const results = async (id: number) => (await api(null, "GET", `/elections/${id}/results`)).body.data;
const sealStatus = async (id: number) => (await api(admin, "GET", `/admin/elections/${id}/seal`)).body.data;
const act = (id: number, name: string) => api(admin, "POST", `/admin/elections/${id}/actions/${name}`);
const election = async (id: number) => (await query("SELECT *, status::text AS status FROM elections WHERE id = $1", [id])).rows[0];
const cron = (authorization?: string) => dispatch("http://localhost/api/cron/daily", { headers: authorization ? { authorization } : {} });
const AUTHORIZED = `Bearer ${process.env.CRON_SECRET}`;
const inMinutes = (n: number) => new Date(Date.now() + n * MINUTE);

/** Supabase's list and remove endpoints over a few objects (the e2e stand-in has no list). */
const objects = new Map<string, Date>();
const listed = new Set<string>();
let storageServer: http.Server;

beforeAll(async () => {
  storageServer = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw);
    res.setHeader("content-type", "application/json");
    if (req.url === "/storage/v1/object/list/pemira-imports" && req.method === "POST") {
      listed.add(body.prefix);
      const under = [...objects].filter(([name]) => name.startsWith(`${body.prefix}/`)).map(([name, at]) => ({ rest: name.slice(body.prefix.length + 1).split("/"), at }));
      const files = under.filter((o) => o.rest.length === 1).map((o) => ({ name: o.rest[0], id: "x", created_at: o.at.toISOString() }));
      const folders = [...new Set(under.filter((o) => o.rest.length > 1).map((o) => o.rest[0]))].map((name) => ({ name, id: null, created_at: null }));
      res.end(JSON.stringify([...folders, ...files].slice(body.offset, body.offset + body.limit)));
    } else if (req.url === "/storage/v1/object/pemira-imports" && req.method === "DELETE") {
      const gone = (body.prefixes as string[]).filter((p) => objects.delete(p));
      res.end(JSON.stringify(gone.map((name) => ({ name }))));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((r) => storageServer.listen(0, "127.0.0.1", r));
  process.env.SUPABASE_URL = `http://127.0.0.1:${(storageServer.address() as AddressInfo).port}`; // before the first use of the server environment
  await loadTargetSeed();
  // Election 6 of the seed ended days ago; kept out of the way of the cron.
  await query("UPDATE elections SET voting_end_at = now() + interval '1 day' WHERE id = $1", [TARGET_SEED.endedUnsealedElectionId]);
  admin = await sessionCookie(ADMIN);
});
afterAll(() => storageServer?.close());

/** The body of the settings form: all six phases, around the given voting window. */
const phaseBody = (start: Date, end: Date) => {
  const day = 86_400_000;
  const before = ["REGISTRATION", "VERIFICATION", "CAMPAIGN", "QUIET_PERIOD"].map((k, i) => ({ key: k, start_at: new Date(start.getTime() - (5 - i) * day), end_at: new Date(start.getTime() - (4 - i) * day) }));
  return { phases: [...before, { key: "VOTING", start_at: start, end_at: end }, { key: "RECAP", start_at: end, end_at: new Date(end.getTime() + day) }] };
};

describe(`when an election is sealed, on ${testDb().engine}`, () => {
  test("closed by an admin: the first results read seals it and returns numbers", async () => {
    const e = await makeElection({ online: [12, 5, 3], stations: [[6, 2, 1]] });
    expect((await election(e.id)).sealed_at).toBeNull();
    const r = await results(e.id);
    expect(r).toMatchObject({ state: "PUBLISHED", total_votes: 29 });
    expect(r.candidates.map((c: { votes: number }) => c.votes)).toEqual([18, 7, 4]);
    expect(r.candidates[0].percentage).toBeCloseTo((18 * 100) / 29, 10);
    expect(r.sealed_at).toBe((await election(e.id)).sealed_at.toISOString());
    expect(await audits(e.id)).toEqual([{ action: "election.seal", actor_account_id: null, metadata: { trigger: "results_read", votes: 29 } }]);
  });

  test("past its scheduled end but inside the grace period: neither a read nor the cron seals it, and it can be extended", async () => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, endedMinutesAgo: 30 });
    const rows = await ballotRows(e.id);
    expect(await results(e.id)).toEqual({ election_id: e.id, election_name: expect.any(String), state: "FINALISING" });
    expect((await sealDueElections()).sealed).not.toContain(e.id);
    expect((await api(admin, "GET", `/admin/monitoring/live-count/${e.id}`)).body.data).toMatchObject({ total_votes: 12, candidate_votes: {}, results_state: "FINALISING" });
    const end = (await election(e.id)).voting_end_at as Date;
    expect(await sealStatus(e.id)).toEqual({
      election_id: e.id,
      state: "FINALISING",
      sealed_at: null,
      auto_seal_at: new Date(end.getTime() + 60 * MINUTE).toISOString(),
      can_seal: true,
      alert: null,
    });
    // A public read has written the scheduled close by now.
    await api(null, "GET", "/elections");
    await query("UPDATE elections SET status = 'VOTING_CLOSED' WHERE id = $1", [e.id]);

    const later = inMinutes(60);
    expect((await api(admin, "PUT", `/admin/elections/${e.id}`, { voting_end_at: later.toISOString() })).status).toBe(200);
    expect(await election(e.id)).toMatchObject({ status: "VOTING_OPEN", voting_end_at: later, sealed_at: null });
    expect(await ballotRows(e.id)).toEqual(rows);
    expect(await audits(e.id)).toEqual([{ action: "election.extend_voting", actor_account_id: ADMIN, metadata: { from: end.toISOString(), to: later.toISOString(), reopened: true } }]);
    expect(await results(e.id)).toMatchObject({ state: "NOT_AVAILABLE" });
  });

  test("an end moved later but not into the future prolongs the grace period only, and is audited", async () => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, endedMinutesAgo: 50, status: "VOTING_CLOSED" });
    expect((await api(admin, "PUT", `/admin/elections/${e.id}`, { voting_end_at: inMinutes(-5).toISOString() })).status).toBe(200);
    expect((await election(e.id)).status).toBe("VOTING_CLOSED");
    expect(await audits(e.id)).toMatchObject([{ action: "election.extend_voting", actor_account_id: ADMIN, metadata: { reopened: false } }]);
  });

  test.each([
    ["an open election", -60, "VOTING_OPEN"],
    ["an ended election inside its grace period", 10, "VOTING_CLOSED"],
  ])("%s whose end is mistyped into the past is not sealed: 409, nothing changed", async (_name, endedMinutesAgo, status) => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, endedMinutesAgo, status });
    const before = await election(e.id);
    const wrong = inMinutes(-24 * 60);
    for (const [path, body] of [["", { voting_end_at: wrong }], ["/phases", phaseBody(before.voting_start_at, wrong)]] as const) {
      const r = await api(admin, "PUT", `/admin/elections/${e.id}${path}`, body);
      expect([r.status, r.body.code]).toEqual([409, "VOTING_END_TOO_EARLY"]);
      expect((await results(e.id)).state).toBe(endedMinutesAgo < 0 ? "NOT_AVAILABLE" : "FINALISING");
      expect((await sealDueElections()).sealed).not.toContain(e.id);
    }
    expect(await election(e.id)).toEqual(before);
    expect(await audits(e.id)).toEqual([]);
  });

  test("an earlier end that leaves the grace period running is accepted, audited, and does not seal", async () => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, endedMinutesAgo: -60 });
    const [from, to] = [(await election(e.id)).voting_end_at as Date, inMinutes(-10)];
    expect((await api(admin, "PUT", `/admin/elections/${e.id}`, { voting_end_at: to })).status).toBe(200);
    expect((await results(e.id)).state).toBe("FINALISING");
    expect(await audits(e.id)).toEqual([{ action: "election.shorten_voting", actor_account_id: ADMIN, metadata: { from: from.toISOString(), to: to.toISOString(), reopened: false } }]);
  });

  test("the settings form, which knows no seconds, can save other phases to the last second of the grace period", async () => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, status: "VOTING_CLOSED" });
    const minute = Math.floor(Date.now() / MINUTE) * MINUTE - 60 * MINUTE;
    const end = new Date(minute + 59_000);
    await query("UPDATE elections SET voting_end_at = $2 WHERE id = $1", [e.id, end]);
    const { voting_start_at: start } = await election(e.id);
    // The end the form sends would be due already; the stored one is not.
    await withClock(new Date(minute + 60 * MINUTE + 30_000), async () => {
      expect((await api(admin, "PUT", `/admin/elections/${e.id}/phases`, phaseBody(start, new Date(minute)))).status).toBe(200);
      expect((await results(e.id)).state).toBe("FINALISING");
    });
    expect(await election(e.id)).toMatchObject({ voting_end_at: end, sealed_at: null });
    expect(await audits(e.id)).toEqual([]);
  });

  test("after the grace period the first results read seals it", async () => {
    const e = await makeElection({ online: [8, 2, 2] }, { adminClosed: false, endedMinutesAgo: 59 });
    expect((await results(e.id)).state).toBe("FINALISING");
    await query("UPDATE elections SET voting_end_at = voting_end_at - interval '1 minute' WHERE id = $1", [e.id]);
    expect(await results(e.id)).toMatchObject({ state: "PUBLISHED", total_votes: 12 });
    expect(await election(e.id)).toMatchObject({ status: "VOTING_CLOSED", current_phase: "RECAP", admin_closed_at: null });
  });

  test("an election that never opened is not sealed, whatever its dates say", async () => {
    const e = await makeElection({ online: [] }, { adminClosed: false, status: "DRAFT", endedMinutesAgo: 10_000 });
    expect((await results(e.id)).state).toBe("NOT_AVAILABLE");
    expect((await sealDueElections()).sealed).not.toContain(e.id);
    expect((await act(e.id, "seal")).body.code).toBe("ELECTION_NOT_ENDED");
    expect((await election(e.id)).sealed_at).toBeNull();
  });

  test("an election that opened and ended without a vote is left to an admin: not sealed by the clock, and it can be postponed", async () => {
    const e = await makeElection({ online: [] }, { adminClosed: false, status: "VOTING_CLOSED", endedMinutesAgo: 600 });
    expect((await results(e.id)).state).toBe("FINALISING");
    expect((await sealDueElections()).sealed).not.toContain(e.id);
    expect((await api(admin, "GET", `/admin/elections/${e.id}/seal`)).body.data ?? (await api(admin, "GET", `/admin/elections/${e.id}/seal`)).body).toMatchObject({ can_seal: true, auto_seal_at: null });
    const [start, end] = [inMinutes(60), inMinutes(120)];
    expect((await api(admin, "PUT", `/admin/elections/${e.id}/phases`, phaseBody(start, end))).status).toBe(200);
    expect(await election(e.id)).toMatchObject({ status: "DRAFT", current_phase: null, sealed_at: null });
    expect((await audits(e.id)).map((a) => a.action)).toEqual(["election.extend_voting", "election.withdraw_opening"]);
  });

  test("an admin may still seal an election without a vote", async () => {
    const e = await makeElection({ online: [] }, { adminClosed: false, status: "VOTING_CLOSED", endedMinutesAgo: 600 });
    expect((await act(e.id, "seal")).status).toBe(200);
    expect((await election(e.id)).sealed_at).not.toBeNull();
  });

  test("a start moved into the future takes an opening back only while nobody has voted", async () => {
    const body = phaseBody(inMinutes(60), inMinutes(120));
    const empty = await makeElection({ online: [] }, { adminClosed: false, endedMinutesAgo: -60 });
    expect((await api(admin, "PUT", `/admin/elections/${empty.id}/phases`, body)).status).toBe(200);
    expect((await election(empty.id)).status).toBe("DRAFT");
    expect((await act(empty.id, "close-voting")).body.code).toBe("ELECTION_NOT_OPEN"); // nothing left that could be sealed by mistake

    const voted = await makeElection({ online: [1, 0, 0] }, { adminClosed: false, endedMinutesAgo: -60 });
    expect((await api(admin, "PUT", `/admin/elections/${voted.id}/phases`, body)).status).toBe(200);
    expect((await election(voted.id)).status).toBe("VOTING_OPEN");
    expect((await audits(voted.id)).map((a) => a.action)).not.toContain("election.withdraw_opening");
  });

  test("an election with votes that ended by the schedule goes on at a later start: open by status, closed to votes until then", async () => {
    const e = await makeElection({ online: [3, 1, 0] }, { adminClosed: false, status: "VOTING_CLOSED", endedMinutesAgo: 30 });
    const [start, end] = [inMinutes(60), inMinutes(120)];
    expect((await api(admin, "PUT", `/admin/elections/${e.id}/phases`, phaseBody(start, end))).status).toBe(200);
    const row = (await election(e.id)) as { status: string; voting_start_at: Date; voting_end_at: Date };
    expect(row).toMatchObject({ status: "VOTING_OPEN", sealed_at: null });
    expect([votingIsOpen(row, inMinutes(30)), votingIsOpen(row, inMinutes(90))]).toEqual([false, true]);
    expect((await results(e.id)).state).not.toBe("PUBLISHED");
  });

  test("the admin seal action: refused while voting is open, allowed inside the grace period, harmless twice", async () => {
    const open = await act(1, "seal");
    expect([open.status, open.body.code]).toEqual([409, "ELECTION_NOT_ENDED"]);
    expect((await act(9999, "seal")).status).toBe(404);

    const e = await makeElection({ online: [9, 3, 3], stations: [[1, 1, 0]] }, { adminClosed: false, endedMinutesAgo: 1 });
    const first = await act(e.id, "seal");
    expect(first.body).toEqual({ success: true, data: { id: e.id, seal: { state: "SEALED", sealed_at: expect.any(String) } } });
    const [rows, groups] = [await ballotRows(e.id), (await query("SELECT xmin::text, * FROM published_groups WHERE election_id = $1 ORDER BY leaf_key", [e.id])).rows];
    expect(groups).toHaveLength(2);

    expect((await act(e.id, "seal")).text).toBe(first.text);
    await sealDueElections();
    await results(e.id);
    expect(await ballotRows(e.id)).toEqual(rows);
    expect((await query("SELECT xmin::text, * FROM published_groups WHERE election_id = $1 ORDER BY leaf_key", [e.id])).rows).toEqual(groups);
    expect(await audits(e.id)).toEqual([{ action: "election.seal", actor_account_id: ADMIN, metadata: { trigger: "admin", votes: 17 } }]);

    for (const refused of [await act(e.id, "open-voting"), await api(admin, "PUT", `/admin/elections/${e.id}`, { voting_end_at: inMinutes(60).toISOString() })]) {
      expect([refused.status, refused.body.code]).toEqual([409, "ELECTION_SEALED"]);
    }
    expect(await sealStatus(e.id)).toMatchObject({ state: "SEALED", can_seal: false, alert: null });
  });
});

describe("an inconsistent database aborts the seal", () => {
  const plant = {
    "a vote without a voted voter": (id: number) =>
      query("UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL WHERE id = (SELECT min(id) FROM voter_status WHERE election_id = $1)", [id]),
    "a voted voter without a vote": (id: number) => query("DELETE FROM votes WHERE id = (SELECT id FROM votes WHERE election_id = $1 LIMIT 1)", [id]),
  };
  test.each(Object.entries(plant))("%s: votes untouched, audit row, admin alert, nothing published", async (_name, corrupt) => {
    const e = await makeElection({ online: [9, 3, 3], stations: [[4, 1, 1]] });
    await corrupt(e.id);
    const rows = await ballotRows(e.id);

    const refused = await act(e.id, "seal");
    expect([refused.status, refused.body.code, refused.body.details]).toEqual([409, "SEAL_FAILED", { code: "TURNOUT_MISMATCH" }]);
    expect(await ballotRows(e.id)).toEqual(rows);
    expect(await storedGroups(e.id)).toEqual({});
    expect(await election(e.id)).toMatchObject({ sealed_at: null });
    const [audit, ...rest] = await audits(e.id);
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ action: "election.seal_failed", actor_account_id: ADMIN, metadata: { trigger: "admin", problem: "TURNOUT_MISMATCH", cells: [{ channel: "ONLINE", tps_id: null }] } });
    expect(await sealStatus(e.id)).toMatchObject({ state: "FINALISING", can_seal: true, alert: { code: "TURNOUT_MISMATCH", at: expect.any(String), message: expect.stringContaining("Suara tidak diubah") } });

    // Reads leave it alone for a while, so that a public endpoint does not fill the audit log; then they try again.
    for (let i = 0; i < 3; i++) expect((await results(e.id)).state).toBe("FINALISING");
    expect(await audits(e.id)).toHaveLength(1);
    await withClock(inMinutes(16), () => results(e.id));
    expect(await audits(e.id)).toHaveLength(2);
    expect((await sealDueElections()).failed).toContain(e.id);
    expect(await ballotRows(e.id)).toEqual(rows);

    // Repaired, it is sealed and the alert is gone.
    await query("DELETE FROM votes WHERE election_id = $1", [e.id]);
    await query("UPDATE voter_status SET has_voted = false, voting_method = NULL, tps_id = NULL, voted_at = NULL WHERE election_id = $1", [e.id]);
    expect((await act(e.id, "seal")).status).toBe(200);
    expect(await sealStatus(e.id)).toMatchObject({ state: "SEALED", alert: null });
  });

  test("the close action still closes, and reports the failed seal", async () => {
    const e = await makeElection({ online: [9, 3, 3] }, { adminClosed: false, endedMinutesAgo: -60 });
    await plant["a vote without a voted voter"](e.id);
    const rows = await ballotRows(e.id);
    const r = await act(e.id, "close-voting");
    expect([r.status, r.body.data]).toMatchObject([200, { status: "VOTING_CLOSED", seal: { state: "FAILED", code: "TURNOUT_MISMATCH" } }]);
    expect(await election(e.id)).toMatchObject({ status: "VOTING_CLOSED", admin_closed_at: expect.any(Date), sealed_at: null });
    expect(await ballotRows(e.id)).toEqual(rows);
    expect((await audits(e.id)).map((a) => a.action)).toEqual(["election.close_voting", "election.seal_failed"]);
  });
});

describe("the published groups stored by the seal", () => {
  const cases: [string, Fixture, (s: number[]) => Record<string, string>, string][] = [
    ["stations of 1, 3 and 4", { online: spread(20), stations: [[1, 0, 0], [2, 1, 0], [2, 1, 1]] }, ([a, b, c]) => ({ ONLINE: "ONLINE", [`TPS:${a}`]: "RESIDUAL", [`TPS:${b}`]: "RESIDUAL", [`TPS:${c}`]: "RESIDUAL" }), "PUBLISHED"],
    ["ONLINE of 3 with two stations of 50", { online: [1, 1, 1], stations: [spread(50), spread(50)] }, ([a, b]) => ({ ONLINE: "RESIDUAL", [`TPS:${a}`]: "RESIDUAL", [`TPS:${b}`]: `TPS:${b}` }), "PUBLISHED"],
    ["a residual that absorbs a large leaf", { online: spread(40), stations: [[2, 0, 0], spread(60)] }, ([a, b]) => ({ ONLINE: "RESIDUAL", [`TPS:${a}`]: "RESIDUAL", [`TPS:${b}`]: `TPS:${b}` }), "PUBLISHED"],
    ["4 votes in total", { online: [1, 0, 0], stations: [[1, 1, 0], [1, 0, 0]] }, ([a, b]) => ({ ONLINE: "RESIDUAL", [`TPS:${a}`]: "RESIDUAL", [`TPS:${b}`]: "RESIDUAL" }), "WITHHELD"],
  ];
  test.each(cases)("%s", async (_name, fixture, expected, state) => {
    const e = await makeElection(fixture);
    const r = await results(e.id);
    expect(r.state).toBe(state);
    expect(await storedGroups(e.id)).toEqual(expected(e.stations));
    // Overall totals include every vote.
    expect(r.total_votes).toBe(e.truth.size);
    if (state === "WITHHELD") {
      expect(Object.keys(r).sort()).toEqual(["election_id", "election_name", "sealed_at", "state", "total_votes"]);
      return;
    }
    const truth = e.candidates.map((c) => [...e.truth.values()].filter((x) => x === c).length);
    expect(r.candidates.map((c: { votes: number }) => c.votes)).toEqual(truth);
    expect(total(await tally(e.id))).toBe(e.truth.size);
    for (const g of r.groups) expect(g.total_votes).toBeGreaterThanOrEqual(5);
    expect(r.groups.reduce((n: number, g: { total_votes: number }) => n + g.total_votes, 0)).toBe(e.truth.size);
    // Channel totals only when they are a union of groups.
    const mixed = expected(e.stations).ONLINE === "RESIDUAL";
    expect(r.channels === null).toBe(mixed);
  });

  test("the tie is always broken the same way", async () => {
    for (let i = 0; i < 5; i++) {
      const e = await makeElection({ online: [1, 1, 1], stations: [spread(50), spread(50)] });
      if (i % 2) await query("UPDATE tps SET name = name WHERE id = $1", [e.stations[0]]); // moves the row behind the other
      await act(e.id, "seal");
      expect(await storedGroups(e.id)).toEqual({ ONLINE: "RESIDUAL", [`TPS:${e.stations[0]}`]: "RESIDUAL", [`TPS:${e.stations[1]}`]: `TPS:${e.stations[1]}` });
    }
  });

  test.each([
    ["all rows", "DELETE FROM published_groups WHERE election_id = $1"],
    ["one leaf", "DELETE FROM published_groups WHERE election_id = $1 AND leaf_key = 'ONLINE'"],
  ])("%s deleted: nothing per-candidate is published, and the admin alert is shown", async (_name, sql) => {
    const e = await makeElection({ online: spread(20), stations: [spread(10)] });
    expect((await results(e.id)).state).toBe("PUBLISHED");
    await tamper("published_groups", sql, [e.id]);
    expect(await results(e.id)).toEqual({ election_id: e.id, election_name: expect.any(String), state: "UNAVAILABLE" });
    const live = (await api(admin, "GET", `/admin/monitoring/live-count/${e.id}`)).body.data;
    expect([live.candidate_votes, live.results_state]).toEqual([{}, "UNAVAILABLE"]);
    expect((await api(admin, "GET", `/admin/elections/${e.id}/candidates`)).text).not.toMatch(/stats|percentage/);
    expect((await sealStatus(e.id)).alert).toMatchObject({ code: "GROUPS_UNUSABLE", message: expect.any(String) });
    const before = await storedGroups(e.id);
    await act(e.id, "seal");
    expect(await storedGroups(e.id)).toEqual(before);
  });
});

describe("the daily cron route", () => {
  test("refuses a call without the secret and does nothing", async () => {
    const e = await makeElection({ online: [5, 1, 1] });
    for (const given of [undefined, "Bearer wrong", process.env.CRON_SECRET, `Bearer ${process.env.CRON_SECRET}x`]) expect((await cron(given)).status).toBe(401);
    expect((await election(e.id)).sealed_at).toBeNull();
  });

  test("seals what is due, removes abandoned uploads, and is safe to run twice", async () => {
    const e = await makeElection({ online: [5, 1, 1] });
    const inconsistent = await makeElection({ online: [5, 1, 1] });
    await query("DELETE FROM votes WHERE election_id = $1", [inconsistent.id]);
    objects.set("elections/1/old.csv", inMinutes(-25 * 60));
    objects.set("elections/2/older.csv", inMinutes(-50 * 60));
    objects.set("elections/2/fresh.csv", inMinutes(-23 * 60));

    const runs = async () => (await query("SELECT actor_account_id, metadata FROM admin_audit_log WHERE action = 'cron.daily' ORDER BY id")).rows;
    const failed = await cron(AUTHORIZED);
    expect(failed.status).toBe(500); // the inconsistent one; everything else was done
    const first = (await failed.json()) as { success: boolean; data: { seal: { sealed: number[]; failed: number[] }; uploads_removed: number } };
    expect(first.success).toBe(false);
    expect(first.data.seal.sealed).toContain(e.id);
    expect(first.data.seal.failed).toContain(inconsistent.id);
    expect(first.data.uploads_removed).toBe(2);
    expect([...objects.keys()]).toEqual(["elections/2/fresh.csv"]);
    expect([...listed]).toEqual(["elections", "elections/1", "elections/2"]);
    expect((await audits(e.id))[0]).toMatchObject({ action: "election.seal", actor_account_id: null, metadata: { trigger: "cron" } });

    await query("UPDATE voter_status SET has_voted = false, voting_method = NULL, voted_at = NULL WHERE election_id = ANY(SELECT id FROM elections WHERE sealed_at IS NULL AND id > 6)");
    await query("DELETE FROM votes WHERE election_id = ANY(SELECT id FROM elections WHERE sealed_at IS NULL AND id > 6)");
    const rows = await ballotRows(e.id);
    expect((await cron(AUTHORIZED)).status).toBe(200);
    const again = await cron(AUTHORIZED);
    const nothing = { seal: { sealed: [], failed: [] }, votes_vacuumed: true, uploads_removed: 0, throttle_rows_removed: 0 };
    expect([again.status, await again.json()]).toEqual([200, { success: true, data: nothing }]);
    expect(await runs()).toEqual([
      { actor_account_id: null, metadata: { ok: false, ...first.data } },
      { actor_account_id: null, metadata: expect.objectContaining({ ok: true }) },
      { actor_account_id: null, metadata: { ok: true, ...nothing } },
    ]);
    expect(await ballotRows(e.id)).toEqual(rows);
  });
});

describe.skipIf(testDb().engine === "pglite")("under concurrency (Docker)", () => {
  let observer: Client;
  let voters: { voterId: number; accountId: number }[];
  let used = 0;
  const actor = { accountId: ADMIN, requestId: "sealing-test" };
  const online = (electionId: number, voterId: number, candidateId: number) => ({ electionId, voterId, candidateId, keyHash: castKeyHash(electionId, voterId, key()) });

  /** An election open for the enrolled voters, with 30 votes already. */
  const openElection = async (votes = [20, 5, 5]) => {
    const e = await makeElection({ online: votes }, { adminClosed: false, endedMinutesAgo: -60 });
    await query(
      `WITH v AS (INSERT INTO election_voters (election_id, voter_id, nim, status) SELECT $1, id, nim, 'VERIFIED' FROM voters WHERE id = ANY($2::bigint[]) RETURNING voter_id)
       INSERT INTO voter_status (election_id, voter_id) SELECT $1, voter_id FROM v`,
      [e.id, voters.map((v) => v.voterId)],
    );
    return e;
  };

  beforeAll(async () => {
    observer = await connect();
    voters = await enrolMany(60);
  });
  afterAll(() => observer?.end());
  beforeEach(() => void (used = 0));

  test("a start moved while the first vote is being recorded: the change waits for the vote, and voting stays open", async () => {
    const e = await openElection([]);
    const voter = await connect();
    try {
      await voter.query("BEGIN");
      await voter.query("SELECT 1 FROM elections WHERE id = $1 FOR KEY SHARE", [e.id]);
      await voter.query("UPDATE voter_status SET has_voted = true, voted_at = now(), voting_method = 'ONLINE' WHERE election_id = $1 AND voter_id = $2", [e.id, voters[0].voterId]);
      let answered = false;
      const moved = api(admin, "PUT", `/admin/elections/${e.id}/phases`, phaseBody(inMinutes(60), inMinutes(120))).finally(() => (answered = true));
      await new Promise((r) => setTimeout(r, 500));
      expect(answered).toBe(false);
      await voter.query("COMMIT");
      expect((await moved).status).toBe(200);
      expect((await election(e.id)).status).toBe("VOTING_OPEN");
    } finally {
      await voter.end();
    }
  });

  test("a results read that cannot get the lock at once answers without waiting", async () => {
    const e = await makeElection({ online: [9, 3, 3] });
    const holder = await connect();
    try {
      for (const lock of ["FOR KEY SHARE", "FOR UPDATE"]) {
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM elections WHERE id = $1 ${lock}`, [e.id]);
        const at = performance.now();
        expect((await results(e.id)).state).toBe("FINALISING");
        expect(performance.now() - at).toBeLessThan(2000);
        await holder.query("ROLLBACK");
      }
    } finally {
      await holder.end();
    }
    expect((await election(e.id)).sealed_at).toBeNull();
    expect((await results(e.id)).state).toBe("PUBLISHED");
  });

  test("old ballots whose VACUUM was skipped after the seal are freed by the cron, which fails while it cannot", async () => {
    await observer.query("CREATE EXTENSION IF NOT EXISTS pgstattuple");
    const dead = async () => Number((await observer.query("SELECT dead_tuple_count AS n FROM pgstattuple('votes')")).rows[0].n);
    const e = await makeElection({ online: [9, 3, 3] });
    await observer.query("VACUUM votes");
    expect(await dead()).toBe(0);
    const holder = await connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE votes IN SHARE UPDATE EXCLUSIVE MODE"); // as another VACUUM holds it
      expect((await act(e.id, "seal")).status).toBe(200);
      expect(await dead()).toBe(15);
      const blocked = await cron(AUTHORIZED);
      expect([blocked.status, (await blocked.json()).data.votes_vacuumed]).toEqual([500, false]);
    } finally {
      await holder.end();
    }
    expect((await cron(AUTHORIZED)).status).toBe(200);
    expect(await dead()).toBe(0);
  });

  test("a seal that runs into the query timeout: the read answers FINALISING, the failure is recorded, votes untouched", async () => {
    const e = await makeElection({ online: [9, 3, 3] });
    const rows = await ballotRows(e.id);
    await observer.query("CREATE FUNCTION slow_votes() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_sleep(4); RETURN NULL; END'");
    await observer.query("CREATE TRIGGER slow_votes AFTER DELETE ON votes FOR EACH STATEMENT EXECUTE FUNCTION slow_votes()");
    try {
      const r = await api(null, "GET", `/elections/${e.id}/results`);
      expect([r.status, r.body.data.state]).toEqual([200, "FINALISING"]);
    } finally {
      await observer.query("DROP FUNCTION slow_votes CASCADE");
    }
    expect(await audits(e.id)).toEqual([{ action: "election.seal_failed", actor_account_id: null, metadata: { trigger: "results_read", problem: "DATABASE_ERROR", sqlstate: null } }]);
    expect((await sealStatus(e.id)).alert).toMatchObject({ code: "DATABASE_ERROR" });
    expect(await ballotRows(e.id)).toEqual(rows);
    expect((await act(e.id, "seal")).status).toBe(200);
  });

  test("close against an in-flight cast, both ways round: the earlier cast is counted, the later refused", async () => {
    const castOp = (id: number, candidate: number): Operation => {
      const v = voters[used++].voterId;
      return (pause) =>
        withTx(async (tx) => {
          const r = await castOnlineInTx(tx, online(id, v, candidate));
          await pause();
          return r;
        });
    };
    const closeOp = (id: number): Operation => (pause) =>
      withTx(async (tx) => {
        const r = await closeVotingInTx(tx, id, actor);
        await pause();
        return r;
      });

    const a = await openElection();
    const castFirst = await interleave(observer, castOp(a.id, a.candidates[1]), closeOp(a.id));
    expect(castFirst).toMatchObject({ first: { status: "fulfilled" }, second: { status: "fulfilled", value: { seal: { state: "sealed" } } }, secondWaited: true });
    expect(await tally(a.id)).toEqual({ [a.candidates[0]]: 20, [a.candidates[1]]: 6, [a.candidates[2]]: 5 });

    const b = await openElection();
    const closeFirst = await interleave(observer, closeOp(b.id), castOp(b.id, b.candidates[1]));
    expect(closeFirst).toMatchObject({ first: { status: "fulfilled" }, second: { status: "rejected", reason: { status: expect.any(Number) } }, secondWaited: true });
    expect(await tally(b.id)).toEqual({ [b.candidates[0]]: 20, [b.candidates[1]]: 5, [b.candidates[2]]: 5 });
    expect((await query("SELECT count(*) AS n FROM voter_status WHERE election_id = $1 AND has_voted", [b.id])).rows).toEqual([{ n: 30 }]);
  });

  test("ten seals and reads at once seal once", async () => {
    const e = await makeElection({ online: [9, 3, 3] });
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? act(e.id, "seal") : api(null, "GET", `/elections/${e.id}/results`))));
    expect(answers.every((x) => x.status === 200)).toBe(true);
    expect((await audits(e.id)).map((x) => x.action)).toEqual(["election.seal"]);
    expect((await results(e.id)).total_votes).toBe(15);
  });

  /** 20 voters who try again as soon as they are answered, until `stop`; returns how long `during` took. */
  async function underCasts(id: number, candidate: number, at: Date | null, during: () => Promise<unknown>): Promise<number> {
    let stop = false;
    const attempt = (voterId: number) => castOnline(online(id, voterId, candidate)).catch(() => {});
    const casters = voters.slice(0, 20).map(async (v) => {
      while (!stop) await (at ? withClock(at, () => attempt(v.voterId)) : attempt(v.voterId));
    });
    await new Promise((r) => setTimeout(r, 300));
    const start = performance.now();
    try {
      await during();
    } finally {
      stop = true;
      await Promise.all(casters);
    }
    return Math.round(performance.now() - start);
  }

  test("voters who keep trying after the scheduled end do not hold up the seal", async () => {
    const e = await openElection();
    const past = inMinutes(120);
    await query("UPDATE elections SET voting_end_at = now() + interval '1 second' WHERE id = $1", [e.id]);
    const ms = await underCasts(e.id, e.candidates[0], past, () => withClock(past, async () => expect((await sealByAdmin(e.id, actor)).state).toBe("sealed")));
    console.log(`[seal under 20 non-stop late casters] ${ms} ms`);
    expect(ms).toBeLessThan(5000);
    expect(total(await tally(e.id))).toBe(30);
  });

  test("closing voting while 20 voters cast without a pause succeeds, and every accepted cast is in the tally", async () => {
    const e = await openElection();
    await checkin(3, "PENDING");
    const ms = await underCasts(e.id, e.candidates[0], null, () => closeVoting(e.id, actor));
    console.log(`[close under 20 non-stop casters] ${ms} ms`);
    expect(ms).toBeLessThan(15_000);
    const voted = (await query<{ n: number }>("SELECT count(*) AS n FROM voter_status WHERE election_id = $1 AND has_voted", [e.id])).rows[0].n;
    expect(total(await tally(e.id))).toBe(voted);
    expect((await election(e.id)).sealed_at).not.toBeNull();
    // Another election's check-in is not touched.
    expect((await query("SELECT status::text AS s FROM tps_checkins WHERE election_id = 1")).rows).toEqual([{ s: "PENDING" }]);
  });
});
