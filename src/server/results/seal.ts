import "server-only";
import { writeAudit } from "../audit";
import { jakartaMidnight, now } from "../clock";
import { isRetryableConflict, query, sqlState, withTx, type Tx } from "../db";
import { lockElectionOrBusy } from "../election/busy";
import { conflict, notFound } from "../http/errors";
import { lockElectionForUpdate, lockElectionForUpdateNoWait, type LockedElection } from "../locks";
import { votingHasEnded, type VotingWindow } from "../voting/window";
import { computeGroups, type Channel } from "./groups";

/**
 * Sealing (plan "Vote secrecy", Sealing). One transaction under FOR UPDATE on the election replaces every ballot by a
 * new row in random order, so that neither the transaction id nor the physical order nor any id or time of a ballot
 * says who cast it; decides the published groups, once; and marks the election sealed, after which the triggers of
 * 0001_init.sql refuse any change.
 *
 * The seal proper runs behind a savepoint: when an assertion fails, everything it did is undone while the caller's
 * transaction goes on to record the failure (and, in the close action, keeps voting closed).
 */
export type SealTrigger = "close" | "admin" | "results_read" | "cron";
export type SealActor = { accountId: number; requestId: string } | null;
export type SealProblem = "TURNOUT_MISMATCH" | "TALLY_CHANGED" | "DATABASE_ERROR";
export type SealOutcome = { state: "sealed"; sealedAt: Date; already: boolean } | { state: "failed"; problem: SealProblem };

/** The committee may still extend voting for this long after the scheduled end, unless an admin closed it. */
export const SEAL_GRACE_MS = 60 * 60_000;
/** After a failed seal, results reads leave the election alone for this long: each attempt writes an audit row. */
export const RETRY_AFTER_FAILURE_MS = 15 * 60_000;

/** Voting has been open: a draft with old dates is never sealed by accident. */
const OPENED: readonly string[] = ["VOTING_OPEN", "VOTING_CLOSED", "CLOSED", "RECAP", "ARCHIVED"];

export const votingWasOpened = (e: Pick<VotingWindow, "status">): boolean => OPENED.includes(e.status);

/** Voting was opened and is over, so an admin may seal. */
export const sealable = (e: VotingWindow, at: Date): boolean => votingWasOpened(e) && votingHasEnded(e, at);

/** When a results read or the cron may seal: at once after an admin close, else after the grace period. Null: never by itself. */
export function autoSealAt(e: VotingWindow): Date | null {
  if (!votingWasOpened(e)) return null;
  if (e.admin_closed_at) return e.admin_closed_at;
  return e.voting_end_at && new Date(e.voting_end_at.getTime() + SEAL_GRACE_MS);
}

export function autoSealIsDue(e: VotingWindow, at: Date): boolean {
  const due = autoSealAt(e);
  return !e.sealed_at && due !== null && at.getTime() >= due.getTime();
}

/**
 * Nobody has voted, on either side. The clock does not seal such an election: it opened and ended by a schedule that
 * nobody moved (a postponement), and a seal could not be undone. An admin still can. After an admin close the clock
 * only finishes what the admin asked for.
 */
export async function nobodyVoted(db: Pick<Tx, "query">, electionId: number): Promise<boolean> {
  const r = await db.query<{ none: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM voter_status WHERE election_id = $1 AND has_voted)
        AND NOT EXISTS (SELECT 1 FROM votes WHERE election_id = $1) AS none`,
    [electionId],
  );
  return r.rows[0].none;
}
const leftToAdmin = async (db: Pick<Tx, "query">, electionId: number, e: VotingWindow) => !e.admin_closed_at && (await nobodyVoted(db, electionId));

/** `autoSealAt`, or null when the clock leaves the election to an admin. */
export const autoSealTime = async (electionId: number, e: VotingWindow): Promise<Date | null> => ((await leftToAdmin({ query }, electionId, e)) ? null : autoSealAt(e));

class SealAssertionError extends Error {
  constructor(
    readonly problem: SealProblem,
    readonly detail: Record<string, unknown>,
  ) {
    super(`seal refused: ${problem}`);
    this.name = "SealAssertionError";
  }
}

type Cell = { channel: Channel; tps_id: number | null; votes: number; voted: number };

/** Ballots and voters who voted, per channel and station. */
const CELLS = `
  SELECT coalesce(v.channel, s.channel) AS channel, nullif(coalesce(v.tps, s.tps), 0) AS tps_id, coalesce(v.n, 0) AS votes, coalesce(s.n, 0) AS voted
    FROM (SELECT channel::text AS channel, coalesce(tps_id, 0) AS tps, count(*) AS n FROM votes WHERE election_id = $1 GROUP BY 1, 2) v
    FULL JOIN (SELECT voting_method::text AS channel, coalesce(tps_id, 0) AS tps, count(*) AS n FROM voter_status WHERE election_id = $1 AND has_voted GROUP BY 1, 2) s
      ON s.channel = v.channel AND s.tps = v.tps
   ORDER BY 1, 2 NULLS FIRST`;

async function tally(tx: Tx, electionId: number): Promise<string> {
  const r = await tx.query(
    "SELECT channel::text AS channel, tps_id, candidate_id, count(*) AS n FROM votes WHERE election_id = $1 GROUP BY 1, 2, 3 ORDER BY 1, 2 NULLS FIRST, 3",
    [electionId],
  );
  return JSON.stringify(r.rows);
}

/** The seal proper. The caller holds FOR UPDATE on the election and undoes everything when this throws. */
async function sealVotes(tx: Tx, e: LockedElection, at: Date): Promise<number> {
  const cells = (await tx.query<Cell>(CELLS, [e.id])).rows;
  const wrong = cells.filter((c) => c.votes !== c.voted);
  if (wrong.length > 0) throw new SealAssertionError("TURNOUT_MISMATCH", { cells: wrong });

  const before = await tally(tx, e.id);
  // The day voting started, for every ballot. An election without a start keeps the first day that has a ballot.
  const firstDay = (await tx.query<{ day: Date | null }>("SELECT min(cast_at) AS day FROM votes WHERE election_id = $1", [e.id])).rows[0].day;
  // The new row takes nothing from the old one but what is counted, and is written in a fresh random order.
  await tx.query(
    `WITH gone AS (DELETE FROM votes WHERE election_id = $1 RETURNING candidate_id, channel, tps_id)
     INSERT INTO votes (id, election_id, candidate_id, token_hash, channel, tps_id, cast_at)
     SELECT gen_random_uuid(), $1, candidate_id, 'sl_' || replace(gen_random_uuid()::text, '-', ''), channel, tps_id, $2
       FROM gone ORDER BY gen_random_uuid()`,
    [e.id, jakartaMidnight(e.voting_start_at ?? firstDay ?? at)],
  );
  if ((await tally(tx, e.id)) !== before) throw new SealAssertionError("TALLY_CHANGED", {});

  await storeGroups(tx, e, cells);
  await tx.query(
    `UPDATE elections SET current_phase = CASE WHEN status = 'VOTING_OPEN' THEN 'RECAP' ELSE current_phase END,
            status = CASE WHEN status = 'VOTING_OPEN' THEN 'VOTING_CLOSED' ELSE status END, sealed_at = $2, updated_at = $2
      WHERE id = $1`,
    [e.id, at],
  );
  return cells.reduce((n, c) => n + c.votes, 0);
}

/** One row per leaf (ONLINE and every station), leaves without votes included, so a sealed election always has rows. */
async function storeGroups(tx: Tx, e: LockedElection, cells: readonly Cell[]): Promise<void> {
  const stations = (await tx.query<{ id: number }>("SELECT id FROM tps WHERE election_id = $1 ORDER BY id", [e.id])).rows.map((r) => r.id);
  const votesOf = (tpsId: number | null) => cells.find((c) => c.tps_id === tpsId)?.votes ?? 0;
  const online = e.online_enabled || votesOf(null) > 0 || stations.length === 0;
  const groups = computeGroups([...(online ? [null] : []), ...stations].map((tpsId) => ({ channel: tpsId === null ? "ONLINE" : "TPS", tpsId, votes: votesOf(tpsId) })));
  await tx.query(
    `INSERT INTO published_groups (election_id, channel, tps_id, group_key)
     SELECT $1, channel::vote_channel, tps_id, group_key FROM unnest($2::text[], $3::bigint[], $4::text[]) AS g(channel, tps_id, group_key)`,
    [e.id, groups.map((g) => g.channel), groups.map((g) => g.tpsId), groups.map((g) => g.groupKey)],
  );
}

/**
 * Seals the election whose row the transaction holds FOR UPDATE, and writes the audit row of the seal or of its
 * failure. Sealing a sealed election changes nothing. The caller has decided that voting is over.
 */
export async function sealInTx(tx: Tx, e: LockedElection, trigger: SealTrigger, actor: SealActor): Promise<SealOutcome> {
  if (e.sealed_at) return { state: "sealed", sealedAt: e.sealed_at, already: true };
  const at = now();
  const audit = (action: string, metadata: Record<string, unknown>) =>
    writeAudit(tx, { actorAccountId: actor?.accountId, action, entityType: "election", entityId: e.id, requestId: actor?.requestId, metadata: { trigger, ...metadata } });
  await tx.query("SAVEPOINT seal");
  try {
    const votes = await sealVotes(tx, e, at);
    await tx.query("RELEASE SAVEPOINT seal");
    await audit("election.seal", { votes });
    return { state: "sealed", sealedAt: at, already: false };
  } catch (err) {
    // A deadlock is retried as a whole transaction; without a server's answer the connection itself is in doubt.
    if (!(err instanceof SealAssertionError) && (isRetryableConflict(err) || !sqlState(err))) throw err;
    await tx.query("ROLLBACK TO SAVEPOINT seal");
    // Only the SQLSTATE of a database error: its detail quotes the ballot.
    const failure = err instanceof SealAssertionError ? { problem: err.problem, ...err.detail } : { problem: "DATABASE_ERROR" as const, sqlstate: sqlState(err) };
    await audit("election.seal_failed", failure);
    return { state: "failed", problem: failure.problem };
  }
}

/**
 * After the seal has committed: frees the replaced row versions, which still carry the transaction ids and the order of
 * the casts for anyone who can read data pages. It neither waits nor fails the action, so it may do nothing (`votes`
 * locked, an error). Autovacuum does not make up for that, a table this small may never reach its threshold: the daily
 * cron does, with a VACUUM that waits and whose failure shows (../cron.ts).
 */
export async function vacuumVotes(): Promise<void> {
  try {
    await query("VACUUM (SKIP_LOCKED) votes");
  } catch (e) {
    console.warn(`[seal] vacuum after the seal failed: ${sqlState(e) ?? (e instanceof Error ? e.message : String(e))}`);
  }
}

/**
 * A seal by the clock that broke off without an answer of its own (a query timeout, a lost connection, a second
 * deadlock): nothing was sealed, or the next read sees that it was. Records it, so that the admin alert shows and
 * reads leave the election alone for a while.
 */
async function recordBrokenOff(electionId: number, trigger: SealTrigger, err: unknown): Promise<void> {
  console.error(`[seal] election ${electionId}: ${sqlState(err) ?? (err instanceof Error ? err.message : String(err))}`);
  const metadata = { trigger, problem: "DATABASE_ERROR" satisfies SealProblem, sqlstate: sqlState(err) ?? null };
  await writeAudit(null, { action: "election.seal_failed", entityType: "election", entityId: electionId, metadata }).catch((e: unknown) =>
    console.error(`[seal] election ${electionId}: failure not recorded: ${e instanceof Error ? e.message : String(e)}`),
  );
}

async function finish(outcome: SealOutcome): Promise<SealOutcome> {
  if (outcome.state === "sealed" && !outcome.already) await vacuumVotes();
  return outcome;
}

/** The admin seal action: any time after voting is over, the grace period included. */
export async function sealByAdmin(electionId: number, actor: NonNullable<SealActor>): Promise<SealOutcome> {
  return finish(
    await withTx(
      async (tx) => {
        const e = await lockElectionOrBusy(tx, electionId);
        if (!e) throw notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");
        if (!e.sealed_at && !sealable(e, now())) throw conflict("ELECTION_NOT_ENDED", "Voting belum berakhir. Tutup voting terlebih dahulu.");
        return sealInTx(tx, e, "admin", actor);
      },
      { retry: true },
    ),
  );
}

const WINDOW = "id, status::text AS status, voting_start_at, voting_end_at, admin_closed_at, sealed_at";

/** The daily backstop: every election that is due. One that fails does not stop the others. */
export async function sealDueElections(): Promise<{ sealed: number[]; failed: number[] }> {
  const rows = (await query<VotingWindow & { id: number }>(`SELECT ${WINDOW} FROM elections WHERE sealed_at IS NULL ORDER BY id`)).rows;
  const result = { sealed: [] as number[], failed: [] as number[] };
  for (const { id } of rows.filter((e) => autoSealIsDue(e, now()))) {
    try {
      const outcome = await withTx(
        async (tx) => {
          const e = await lockElectionForUpdate(tx, id);
          return e && autoSealIsDue(e, now()) && !(await leftToAdmin(tx, id, e)) ? sealInTx(tx, e, "cron", null) : null;
        },
        { retry: true },
      );
      if (outcome) result[(await finish(outcome)).state].push(id);
    } catch (e) {
      await recordBrokenOff(id, "cron", e);
      result.failed.push(id);
    }
  }
  return result;
}

/**
 * Called by every read of results, before it reads them: seals the election if that is due. Never waits: when anyone
 * holds a lock on the election, or the seal breaks off, the answer is "not sealed yet". Returns whether the election is sealed.
 */
export async function ensureSealed(electionId: number): Promise<boolean> {
  const e = (await query<VotingWindow>(`SELECT ${WINDOW} FROM elections WHERE id = $1`, [electionId])).rows[0];
  if (!e || e.sealed_at) return !!e;
  if (!autoSealIsDue(e, now()) || (await leftToAdmin({ query }, electionId, e))) return false;
  const failure = await lastSealFailure(electionId);
  if (failure && now().getTime() - failure.at.getTime() < RETRY_AFTER_FAILURE_MS) return false;
  try {
    const outcome = await withTx(async (tx): Promise<SealOutcome | null> => {
      const locked = await lockElectionForUpdateNoWait(tx, electionId);
      if (locked.kind !== "locked") return null;
      if (!locked.election.sealed_at && !autoSealIsDue(locked.election, now())) return null;
      return sealInTx(tx, locked.election, "results_read", null);
    });
    return outcome !== null && (await finish(outcome)).state === "sealed";
  } catch (err) {
    await recordBrokenOff(electionId, "results_read", err);
    return false;
  }
}

export async function lastSealFailure(electionId: number): Promise<{ problem: SealProblem; at: Date } | null> {
  const r = await query<{ problem: SealProblem; at: Date }>(
    `SELECT metadata->>'problem' AS problem, created_at AS at FROM admin_audit_log
      WHERE entity_type = 'election' AND entity_id = $1 AND action = 'election.seal_failed' ORDER BY id DESC LIMIT 1`,
    [String(electionId)],
  );
  return r.rows[0] ?? null;
}
