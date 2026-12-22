import "server-only";
import { sqlState, type Tx } from "./db";

/**
 * Named lock helpers: the only code that takes row or advisory locks (plan "Lock table"). Each helper asks the
 * transaction's `LockLedger` first, so a call that breaks the global order throws `LockOrderError` before any
 * lock is requested.
 *
 * | Operation (owner step)                         | roll | election      | voters | voter_status | check-ins | accounts, sessions |
 * |------------------------------------------------|------|---------------|--------|--------------|-----------|--------------------|
 * | cast online / at a station (22, 31)            |  -   | KEY SHARE     |   -    | FOR UPDATE   | FOR UPDATE|  -                 |
 * |   the cast then takes all `candidates` of the election KEY SHARE (`lockElectionCandidates`, for secrecy) and, as |
 * |   its last write, UPDATEs the voter's `election_voters` row (`voted_at`) under the `voter_status` lock           |
 * |   a cast first takes the voter's own cast lock (advisory, `lockCastsOf`), before any other; only casts wait for   |
 * |   it, the receipt read tries it; a cast of a voter who voted, or while voting is not open, takes no other lock    |
 * | create a check-in (31)                         |  -   | KEY SHARE     |   -    | FOR UPDATE   | insert    |  -                 |
 * | approve / reject / cancel a check-in (31)      |  -   | KEY SHARE     |   -    | FOR UPDATE   | FOR UPDATE|  -                 |
 * | import commit (28)                             | yes  | KEY SHARE     | upsert | never locked |  -        | insert missing     |
 * | single-voter add / edit / patch (26)           | yes  | KEY SHARE     | update | FOR UPDATE*  |  -        | account if changed |
 * | blacklist / unblacklist / eligibility (26)     | yes  | KEY SHARE     |   -    | FOR UPDATE   | FOR UPDATE| account, sessions  |
 * | delete a voter (26)                            | yes  | KEY SHARE     | delete | FOR UPDATE   | FOR UPDATE| account, sessions  |
 * | close voting (23)                              | never| FOR UPDATE    |   -    | reads        | bulk upd. |  -                 |
 * | seal from admin action or cron (23)            | never| FOR UPDATE    |   -    | reads        |  -        |  -                 |
 * | seal from a results read (23)                  | never| UPDATE NOWAIT |   -    | reads        |  -        |  -                 |
 * | change the voting schedule (23)                |  -   | NO KEY UPDATE |   -    |  -           |  -        |  -                 |
 * |   a later start, voting opened, no vote yet    | never| FOR UPDATE    |   -    | reads        |  -        |  -                 |
 * | sign-in, refresh, logout, set password (14-17) |  -   |  -            |   -    |  -           |  -        | account, sessions  |
 * | issue / revoke activation codes (29)           |  -   |  -            |   -    |  -           |  -        | accounts           |
 * | delete an account (15, 27)                     |  -   |  -            |   -    |  -           | FOR UPDATE| account            |
 * | lazy status update on a read (20)              | its own short transaction, plain UPDATE, never inside any of the above |
 */

/**
 * Namespace of the roll advisory lock: `pg_advisory_xact_lock(ROLL_ADVISORY_LOCK_NAMESPACE, election_id)`.
 * A fixed int4 ("PMR" + 0x01) so no other two-key advisory lock of this database can collide with it.
 */
export const ROLL_ADVISORY_LOCK_NAMESPACE = 0x504d5201;

const INT4_MAX = 2_147_483_647;
function int4(id: number, what: string): number {
  if (!Number.isSafeInteger(id) || id < 1 || id > INT4_MAX) throw new RangeError(`${what} ${id} does not fit the advisory lock key (int4)`);
  return id;
}

/**
 * The roll advisory lock of one election, first in every operation that adds, edits or removes a voter's
 * enrolment (import commit, single-voter add/edit/patch, blacklist, eligibility, delete). Released at commit
 * or rollback. Never requested by anything that holds a lock on the election row (the ledger refuses it).
 */
export async function lockRoll(tx: Tx, electionId: number): Promise<void> {
  tx.locks.roll(electionId);
  await tx.query("SELECT pg_advisory_xact_lock($1::int4, $2::int4)", [ROLL_ADVISORY_LOCK_NAMESPACE, int4(electionId, "election id")]);
}

/** As the roll's namespace ("PMR" + 0x02): `(CAST_ADVISORY_LOCK_NAMESPACE, voter_id)`. */
export const CAST_ADVISORY_LOCK_NAMESPACE = 0x504d5202;

/**
 * One cast of a voter at a time, first in the transaction of every cast. It gives two things:
 * - who holds it, or sees that nobody does, knows that no cast of this voter is undecided;
 * - a voter who repeats casts has one key-share lock on the election at a time, not one overlapping the next, so the
 *   `FOR UPDATE` of a close or a seal gets its turn.
 */
export async function lockCastsOf(tx: Tx, voterId: number): Promise<void> {
  tx.locks.cast(voterId);
  await tx.query("SELECT pg_advisory_xact_lock($1::int4, $2::int4)", [CAST_ADVISORY_LOCK_NAMESPACE, int4(voterId, "voter id")]);
}

/** Whether a cast of this voter is undecided right now. Never waits, and does not hold up another reader. */
export async function castUndecided(tx: Tx, voterId: number): Promise<boolean> {
  tx.locks.cast(voterId);
  const r = await tx.query<{ free: boolean }>("SELECT pg_try_advisory_xact_lock_shared($1::int4, $2::int4) AS free", [CAST_ADVISORY_LOCK_NAMESPACE, int4(voterId, "voter id")]);
  return !r.rows[0].free;
}

/** The election columns every locking caller needs to decide what it may do. */
export type LockedElection = {
  id: number;
  status: string;
  online_enabled: boolean;
  tps_enabled: boolean;
  voting_start_at: Date | null;
  voting_end_at: Date | null;
  admin_closed_at: Date | null;
  sealed_at: Date | null;
};

const ELECTION_COLUMNS = "id, status::text AS status, online_enabled, tps_enabled, voting_start_at, voting_end_at, admin_closed_at, sealed_at";

/**
 * `FOR KEY SHARE` on the election row: casts, check-ins, the import and the roll operations. Conflicts with the
 * close and seal's `FOR UPDATE`, not with the lazy status `UPDATE`, so polls never queue behind casts.
 * Returns null when the election does not exist.
 */
export async function lockElectionKeyShare(tx: Tx, electionId: number): Promise<LockedElection | null> {
  tx.locks.election(electionId, "KEY SHARE");
  const r = await tx.query<LockedElection>(`SELECT ${ELECTION_COLUMNS} FROM elections WHERE id = $1 FOR KEY SHARE`, [electionId]);
  return r.rows[0] ?? null;
}

/**
 * The election row as committed now, for a caller that holds `FOR KEY SHARE` on it and has waited for another lock since:
 * that lock mode lets an admin change the schedule meanwhile.
 */
export async function rereadElection(tx: Tx, electionId: number): Promise<LockedElection> {
  if (tx.locks.electionLock?.id !== electionId) throw new Error("rereadElection: the transaction must hold the election row");
  return (await tx.query<LockedElection>(`SELECT ${ELECTION_COLUMNS} FROM elections WHERE id = $1`, [electionId])).rows[0];
}

/** `FOR UPDATE` on the election row, taken first: close voting and seal (admin action, cron). */
export async function lockElectionForUpdate(tx: Tx, electionId: number): Promise<LockedElection | null> {
  tx.locks.election(electionId, "UPDATE");
  const r = await tx.query<LockedElection>(`SELECT ${ELECTION_COLUMNS} FROM elections WHERE id = $1 FOR UPDATE`, [electionId]);
  return r.rows[0] ?? null;
}

/**
 * `FOR NO KEY UPDATE` on the election row: a change of the schedule that depends on the schedule it replaces. The lock
 * a plain `UPDATE` of the row takes anyway, so it waits for no cast; it waits for a close or a seal.
 */
export async function lockElectionForSchedule(tx: Tx, electionId: number): Promise<LockedElection | null> {
  tx.locks.election(electionId, "NO KEY UPDATE");
  const r = await tx.query<LockedElection>(`SELECT ${ELECTION_COLUMNS} FROM elections WHERE id = $1 FOR NO KEY UPDATE`, [electionId]);
  return r.rows[0] ?? null;
}

export type NoWaitResult = { kind: "locked"; election: LockedElection } | { kind: "busy" } | { kind: "missing" };

/**
 * `FOR UPDATE NOWAIT` for the seal triggered by a results read: if anyone holds a conflicting lock the read
 * answers "being finalised" instead of waiting. A busy lock aborts the transaction (55P03); the caller must
 * return without further statements.
 */
export async function lockElectionForUpdateNoWait(tx: Tx, electionId: number): Promise<NoWaitResult> {
  tx.locks.election(electionId, "UPDATE");
  try {
    const r = await tx.query<LockedElection>(`SELECT ${ELECTION_COLUMNS} FROM elections WHERE id = $1 FOR UPDATE NOWAIT`, [electionId]);
    return r.rows[0] ? { kind: "locked", election: r.rows[0] } : { kind: "missing" };
  } catch (e) {
    if (sqlState(e) === "55P03") return { kind: "busy" };
    throw e;
  }
}

const ids = (rows: { id: number }[]) => rows.map((r) => r.id);

/** `voters` rows, ascending id (single-voter edit and delete). Returns the ids locked. */
export async function lockVoters(tx: Tx, voterIds: readonly number[]): Promise<number[]> {
  tx.locks.enter("voters");
  const r = await tx.query<{ id: number }>("SELECT id FROM voters WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE", [voterIds]);
  tx.locks.record("voters", ids(r.rows));
  return ids(r.rows);
}

/**
 * `voters` rows for an edit that leaves the key alone, `FOR NO KEY UPDATE`, ascending id. Unlike `FOR UPDATE` it does
 * not conflict with the `FOR KEY SHARE` a check-in's foreign key takes on the voter while holding `voter_status`,
 * which would otherwise wait in a circle with an edit that locks `voter_status` next.
 */
export async function lockVotersForEdit(tx: Tx, voterIds: readonly number[]): Promise<number[]> {
  tx.locks.enter("voters");
  const r = await tx.query<{ id: number }>("SELECT id FROM voters WHERE id = ANY($1::bigint[]) ORDER BY id FOR NO KEY UPDATE", [voterIds]);
  tx.locks.record("voters", ids(r.rows));
  return ids(r.rows);
}

export type LockedVoterStatus = {
  id: number;
  voter_id: number;
  is_eligible: boolean;
  has_voted: boolean;
  voting_method: string | null;
  tps_id: number | null;
  voted_at: Date | null;
  cast_idempotency_key_hash: string | null;
};

/** `voter_status` rows of one election for the given voters, `FOR UPDATE`, ascending `voter_status.id`. */
export async function lockVoterStatus(tx: Tx, electionId: number, voterIds: readonly number[]): Promise<LockedVoterStatus[]> {
  tx.locks.enter("voter_status");
  const r = await tx.query<LockedVoterStatus>(
    `SELECT id, voter_id, is_eligible, has_voted, voting_method::text AS voting_method, tps_id, voted_at, cast_idempotency_key_hash
       FROM voter_status WHERE election_id = $1 AND voter_id = ANY($2::bigint[]) ORDER BY id FOR UPDATE`,
    [electionId, voterIds],
  );
  tx.locks.record("voter_status", ids(r.rows));
  return r.rows;
}

/** The open (PENDING or APPROVED) check-ins of one voter in one election, `FOR UPDATE`, ascending id. */
export async function lockOpenCheckins(tx: Tx, electionId: number, voterId: number): Promise<{ id: number; tps_id: number; status: string; expires_at: Date }[]> {
  tx.locks.enter("checkins");
  const r = await tx.query<{ id: number; tps_id: number; status: string; expires_at: Date }>(
    `SELECT id, tps_id, status::text AS status, expires_at FROM tps_checkins
      WHERE election_id = $1 AND voter_id = $2 AND status IN ('PENDING', 'APPROVED') ORDER BY id FOR UPDATE`,
    [electionId, voterId],
  );
  tx.locks.record("checkins", ids(r.rows));
  return r.rows;
}

/**
 * Every open check-in of the election becomes EXPIRED (close voting). Needs FOR UPDATE on the election, under which
 * no cast, check-in or roll operation can hold or create one. Deleting an account can: it locks the check-ins that
 * account approved or rejected without the election, by id, while this UPDATE takes them in any order. The two can
 * deadlock; the callers' retry solves it. Returns how many.
 */
export async function expireOpenCheckins(tx: Tx, electionId: number, at: Date): Promise<number> {
  if (tx.locks.electionLock?.id !== electionId || tx.locks.electionLock.mode !== "UPDATE") throw new Error("expiring every check-in needs FOR UPDATE on the election");
  tx.locks.enter("checkins");
  const r = await tx.query("UPDATE tps_checkins SET status = 'EXPIRED', ended_at = $2 WHERE election_id = $1 AND status IN ('PENDING', 'APPROVED')", [electionId, at]);
  return r.rowCount ?? 0;
}

/** Check-in rows by id (operator approve, reject, cancel), `FOR UPDATE`, ascending id. */
export async function lockCheckins(tx: Tx, checkinIds: readonly number[]): Promise<{ id: number; election_id: number; tps_id: number; voter_id: number; status: string; expires_at: Date }[]> {
  tx.locks.enter("checkins");
  const r = await tx.query<{ id: number; election_id: number; tps_id: number; voter_id: number; status: string; expires_at: Date }>(
    `SELECT id, election_id, tps_id, voter_id, status::text AS status, expires_at FROM tps_checkins
      WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
    [checkinIds],
  );
  tx.locks.record("checkins", ids(r.rows));
  return r.rows;
}

/**
 * Every candidate of the election, deleted ones included (the caller refuses those), `FOR KEY SHARE`, ascending id: taken by a cast right before it inserts the
 * ballot, and only there. Not a level of the lock table: the ballot's foreign key takes the same lock on the chosen
 * candidate anyway, and nothing that locks a candidate more strongly waits for a voter-side row.
 *
 * It exists for secrecy. A row lock writes the transaction id into the locked row (`xmax`, or a multixact whose
 * members anyone with SQL can list), so locking only the chosen candidate would leave "this transaction chose this
 * candidate" outside `votes`, where sealing does not erase it. With all of them locked alike the marks say nothing.
 */
export async function lockElectionCandidates(tx: Tx, electionId: number): Promise<{ id: number; status: string; deleted: boolean }[]> {
  const r = await tx.query<{ id: number; status: string; deleted: boolean }>("SELECT id, status::text AS status, deleted_at IS NOT NULL AS deleted FROM candidates WHERE election_id = $1 ORDER BY id FOR KEY SHARE", [electionId]);
  return r.rows;
}

/** `user_accounts` rows, ascending id. */
export async function lockAccounts(tx: Tx, accountIds: readonly number[]): Promise<number[]> {
  tx.locks.enter("user_accounts");
  const r = await tx.query<{ id: number }>("SELECT id FROM user_accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE", [accountIds]);
  tx.locks.record("user_accounts", ids(r.rows));
  return ids(r.rows);
}

/** The sessions of the given accounts (all, or only unrevoked), ascending `user_sessions.id`. */
export async function lockSessionsOfAccounts(tx: Tx, accountIds: readonly number[], opts: { unrevokedOnly?: boolean } = {}): Promise<number[]> {
  tx.locks.enter("user_sessions");
  const r = await tx.query<{ id: number }>(
    `SELECT id FROM user_sessions WHERE user_id = ANY($1::bigint[])${opts.unrevokedOnly ? " AND revoked_at IS NULL" : ""} ORDER BY id FOR UPDATE`,
    [accountIds],
  );
  tx.locks.record("user_sessions", ids(r.rows));
  return ids(r.rows);
}
