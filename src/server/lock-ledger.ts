import "server-only";

/**
 * Bookkeeping that makes the lock table of the plan ("Lock table") executable: one global order, never
 * reversed, and never an upgrade of the election lock.
 *
 *   roll advisory lock < the voter's cast lock (advisory) < election row < voters rows < voter_status rows < check-in rows
 *     < user_accounts rows < user_sessions rows; within one table rows in ascending id.
 *
 * Every helper in `src/server/locks.ts` asks the transaction's ledger before it sends its statement; a request
 * that would break the order throws `LockOrderError` instead of risking a deadlock. Consequences that the
 * plan states separately and that follow from the order:
 * - nothing that holds a lock on the election row (in particular FOR UPDATE) can take the roll advisory lock;
 * - a transaction takes its strongest election lock first: KEY SHARE followed by FOR UPDATE is refused.
 */
export const LOCK_LEVELS = ["roll", "cast", "election", "voters", "voter_status", "checkins", "user_accounts", "user_sessions"] as const;
export type LockLevel = (typeof LOCK_LEVELS)[number];
export type ElectionLockMode = "KEY SHARE" | "NO KEY UPDATE" | "UPDATE";

export class LockOrderError extends Error {
  constructor(message: string) {
    super(`lock order violated: ${message}`);
    this.name = "LockOrderError";
  }
}

const rank = (l: LockLevel) => LOCK_LEVELS.indexOf(l);
type RowLevel = Exclude<LockLevel, "roll" | "cast" | "election">;

export class LockLedger {
  #highest = -1;
  /** Highest row id locked so far per level (ascending order within one table). */
  #lastId = new Map<RowLevel, number>();
  #election: { id: number; mode: ElectionLockMode } | null = null;
  #roll = new Set<number>();
  readonly taken: { level: LockLevel; detail: string }[] = [];

  #checkLevel(level: LockLevel, what: string) {
    const r = rank(level);
    if (r < this.#highest) {
      throw new LockOrderError(`${what} requested after a ${LOCK_LEVELS[this.#highest]} lock`);
    }
  }

  /** Before `pg_advisory_xact_lock(namespace, electionId)`. */
  roll(electionId: number) {
    if (this.#roll.has(electionId)) return;
    this.#checkLevel("roll", `roll advisory lock (election ${electionId})`);
    if (this.#roll.size > 0) throw new LockOrderError("a transaction takes the roll advisory lock of one election only");
    this.#roll.add(electionId);
    this.#highest = Math.max(this.#highest, rank("roll"));
    this.taken.push({ level: "roll", detail: `election ${electionId}` });
  }

  /** Before the advisory lock on the casts of one voter. */
  cast(voterId: number) {
    this.#checkLevel("cast", `cast lock (voter ${voterId})`);
    if (this.taken.some((t) => t.level === "cast")) throw new LockOrderError("a transaction takes the cast lock of one voter, once");
    this.#highest = Math.max(this.#highest, rank("cast"));
    this.taken.push({ level: "cast", detail: `voter ${voterId}` });
  }

  /** Before `SELECT ... FROM elections ... FOR KEY SHARE | FOR UPDATE [NOWAIT]`. */
  election(electionId: number, mode: ElectionLockMode) {
    if (this.#election) {
      if (this.#election.id !== electionId) throw new LockOrderError("a transaction locks one election row only");
      if (this.#election.mode === mode || this.#election.mode === "UPDATE") return; // FOR UPDATE already covers KEY SHARE
      throw new LockOrderError(`election ${electionId}: FOR ${mode} after FOR ${this.#election.mode} is an upgrade; take the strongest lock first`);
    }
    this.#checkLevel("election", `election row lock (FOR ${mode})`);
    this.#election = { id: electionId, mode };
    this.#highest = Math.max(this.#highest, rank("election"));
    this.taken.push({ level: "election", detail: `${electionId} FOR ${mode}` });
  }

  /** Before a statement that locks rows of one table (`SELECT ... ORDER BY id FOR UPDATE`). */
  enter(level: RowLevel) {
    this.#checkLevel(level, `${level} rows`);
    this.#highest = Math.max(this.#highest, rank(level));
  }

  /**
   * After that statement, with the ids it locked (in the order it locked them). Within one table every row is
   * locked in ascending id across the whole transaction; a later statement that locked a lower id is refused.
   */
  record(level: RowLevel, ids: readonly number[]) {
    let last = this.#lastId.get(level);
    for (const id of ids) {
      if (last !== undefined && id < last) {
        throw new LockOrderError(`${level} row ${id} locked after row ${last} (ascending id within a table)`);
      }
      last = id;
    }
    if (last !== undefined) this.#lastId.set(level, last);
    this.taken.push({ level, detail: ids.join(",") });
  }

  get electionLock() {
    return this.#election;
  }
}
