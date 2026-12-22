/** Elections with known ballots for the sealing and publication suites (plan step 23). */
import { randomUUID } from "node:crypto";
import { query, withTx } from "@/server/db";

const HOUR = 3_600_000;
let serial = 0;

/** Votes per candidate, in candidate order. */
export type Counts = readonly number[];
export type Fixture = { online: Counts; stations?: readonly Counts[] };
export type MadeElection = { id: number; candidates: number[]; stations: number[]; truth: Map<number, number> };

export const sum = (c: readonly number[]) => c.reduce((a, b) => a + b, 0);
/** `n` votes spread over three candidates, the first the most popular. */
export const spread = (n: number): Counts => [n - 2 * Math.floor(n / 4), Math.floor(n / 4), Math.floor(n / 4)];

/**
 * New voters of the election who have voted as `cells` say, one minute apart, with their ballots stored in the same
 * order: the physical order of `votes` is the voting order until a seal changes it. Returns voter to candidate.
 */
export async function addVotes(electionId: number, candidates: readonly number[], cells: readonly { tpsId: number | null; counts: Counts }[]): Promise<Map<number, number>> {
  const ballots = cells.flatMap(({ tpsId, counts }) => counts.flatMap((n, i) => Array.from({ length: n }, () => ({ tpsId, candidate: candidates[i] }))));
  const nims = ballots.map(() => `R${String(++serial).padStart(7, "0")}`);
  const channels = ballots.map((b) => (b.tpsId === null ? "ONLINE" : "TPS"));
  const tps = ballots.map((b) => b.tpsId);
  const ids = await withTx(async (tx) => {
    const v = await tx.query<{ id: number }>(
      `INSERT INTO voters (nim, name, voter_type) SELECT nim, 'Pemilih Hasil ' || nim, 'STUDENT' FROM unnest($1::text[]) WITH ORDINALITY AS u(nim, i) ORDER BY i RETURNING id`,
      [nims],
    );
    const voters = v.rows.map((r) => r.id);
    await tx.query("INSERT INTO election_voters (election_id, voter_id, nim, status) SELECT $1, v, n, 'VERIFIED' FROM unnest($2::bigint[], $3::text[]) AS u(v, n)", [electionId, voters, nims]);
    await tx.query(
      `INSERT INTO voter_status (election_id, voter_id, has_voted, voting_method, tps_id, voted_at)
       SELECT $1, v, true, c::voting_method, t, now() - interval '20 hours' + i * interval '1 minute'
         FROM unnest($2::bigint[], $3::text[], $4::bigint[]) WITH ORDINALITY AS u(v, c, t, i)`,
      [electionId, voters, channels, tps],
    );
    await tx.query(
      `INSERT INTO votes (election_id, candidate_id, token_hash, channel, tps_id, cast_at)
       SELECT $1, k, h, c::vote_channel, t, date_trunc('day', now() AT TIME ZONE 'Asia/Jakarta') AT TIME ZONE 'Asia/Jakarta'
         FROM unnest($2::bigint[], $3::text[], $4::text[], $5::bigint[]) WITH ORDINALITY AS u(k, h, c, t, i) ORDER BY i`,
      [electionId, ballots.map((b) => b.candidate), ballots.map(() => `bl_${randomUUID().replaceAll("-", "")}`), channels, tps],
    );
    return voters;
  });
  return new Map(ids.map((id, i) => [id, ballots[i].candidate]));
}

export type When = { endedMinutesAgo?: number; adminClosed?: boolean; status?: string; online?: boolean };

/** An unsealed election whose voting is over; by default an admin closed it, so it is due for sealing. */
export async function makeElection(f: Fixture, when: When = {}): Promise<MadeElection> {
  const { endedMinutesAgo = 5, adminClosed = true, status = adminClosed ? "VOTING_CLOSED" : "VOTING_OPEN", online = true } = when;
  const end = new Date(Date.now() - endedMinutesAgo * 60_000);
  const n = ++serial;
  const id = (
    await query<{ id: number }>(
      `INSERT INTO elections (code, slug, name, year, status, online_enabled, tps_enabled, voting_start_at, voting_end_at, admin_closed_at)
       VALUES ('HASIL-' || $1, 'hasil-' || $1, 'Pemilu Hasil ' || $1, 2026, $2::election_status, $3, true, $4, $5, $6) RETURNING id`,
      [String(n), status, online, new Date(end.getTime() - 48 * HOUR), end, adminClosed ? end : null],
    )
  ).rows[0].id;
  const width = Math.max(1, f.online.length, ...(f.stations ?? []).map((s) => s.length));
  const ids = (sql: string, length: number) =>
    query<{ id: number }>(sql, [id, length]).then((r) => r.rows.map((x) => x.id).sort((a, b) => a - b));
  const candidates = await ids("INSERT INTO candidates (election_id, number, name, status) SELECT $1, i, 'Calon ' || i, 'PUBLISHED' FROM generate_series(1, $2::int) i RETURNING id", width);
  const stations = await ids(
    `INSERT INTO tps (election_id, code, name, location, status, voting_date, open_time, close_time)
     SELECT $1, 'T' || i, 'TPS ' || i, 'Aula', 'ACTIVE', current_date, '08:00', '16:00' FROM generate_series(1, $2::int) i RETURNING id`,
    f.stations?.length ?? 0,
  );
  const cells = [{ tpsId: null as number | null, counts: f.online }, ...(f.stations ?? []).map((counts, i) => ({ tpsId: stations[i] as number | null, counts }))];
  return { id, candidates, stations, truth: await addVotes(id, candidates, cells) };
}

/** Every stored ballot with its row version and place: equal snapshots mean the table was not touched. */
export const ballotRows = async (electionId: number) => (await query("SELECT ctid::text, xmin::text, * FROM votes WHERE election_id = $1 ORDER BY ctid", [electionId])).rows;

/** Leaf key to group key, as stored. */
export async function storedGroups(electionId: number): Promise<Record<string, string>> {
  const r = await query<{ leaf_key: string; group_key: string }>("SELECT leaf_key, group_key FROM published_groups WHERE election_id = $1 ORDER BY tps_id NULLS FIRST", [electionId]);
  return Object.fromEntries(r.rows.map((x) => [x.leaf_key, x.group_key]));
}

/** What the database refuses to anyone: used to plant faults in a sealed election. */
export async function tamper(table: "votes" | "published_groups", sql: string, params: unknown[]): Promise<void> {
  await query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
  try {
    await query(sql, params);
  } finally {
    await query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
  }
}

export const audits = async (electionId: number) =>
  (
    await query<{ action: string; actor_account_id: number | null; metadata: Record<string, unknown> }>(
      "SELECT action, actor_account_id, metadata FROM admin_audit_log WHERE entity_type = 'election' AND entity_id = $1 ORDER BY id",
      [String(electionId)],
    )
  ).rows;
