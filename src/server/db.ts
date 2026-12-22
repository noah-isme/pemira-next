import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { attachDatabasePool } from "@vercel/functions";
import pg, { Pool, type PoolClient, type QueryResult, type QueryResultRow } from "pg";
import { getServerEnv } from "@/env/server";
import { databaseConnection } from "./db-connection";
import { ApiError } from "./http/api-error";
import { LockLedger } from "./lock-ledger";

/**
 * Data access (plan "Data access"): the one `pg` pool of the process, transactions, type parsers, timeouts,
 * the 503 mapping of an unavailable database and the retry helper for deadlocks and serialization failures.
 *
 * Rules every server module follows:
 * - Plain parameterised SQL. Never a named prepared statement (the Supabase transaction pooler has none).
 * - Inside `withTx(fn)` every statement goes through the `tx` it hands out. A pool query while a transaction
 *   of the same request is open (`query()` or a nested `withTx`) throws `PoolQueryInsideTransactionError`:
 *   it would run outside the transaction and, with `DB_POOL_MAX=1` (PGlite), wait for ever on itself.
 * - Row locks only through `src/server/locks.ts`, which implements the lock table of the plan.
 */

// ------------------------------------------------------------------------------------------ type parsers

const OID = {
  INT8: 20,
  NUMERIC: 1700,
  DATE: 1082,
  TIMESTAMP: 1114,
  INT8_ARRAY: 1016,
  TEXT_ARRAY: 1009,
  DATE_ARRAY: 1182,
  TIMESTAMP_ARRAY: 1115,
} as const;

const builtin = (oid: number) => pg.types.getTypeParser(oid, "text") as (v: string) => unknown;
const parseTextArray = builtin(OID.TEXT_ARRAY) as (v: string) => (string | null)[];

/** `int8` as a JS number. Ids, counts and `count(*)` are int8; a value beyond 2^53 is an error, never a rounding. */
export function parseInt8(v: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new RangeError(`int8 value ${v} is outside the safe integer range`);
  return n;
}

const TS_NO_ZONE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?$/;

/** `timestamp without time zone` is stored as UTC by this app (and by `now()` defaults on Supabase sessions). */
export function parseTimestampAsUtc(v: string): Date {
  const m = TS_NO_ZONE.exec(v);
  if (!m) throw new TypeError(`unexpected timestamp value ${JSON.stringify(v)}`);
  const ms = m[7] ? Math.floor(Number(`0${m[7]}`) * 1000) : 0;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms));
}

/** `date` stays the calendar date text `YYYY-MM-DD`: no time zone can move it to another day. */
const parseDate = (v: string) => v;

/** `numeric` stays exact text. Convert per column with `numericToNumber` where a JSON number is the contract. */
const parseNumeric = (v: string) => v;

export function numericToNumber(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new RangeError(`numeric value ${v} is not finite`);
  return n;
}

const mapArray =
  <T>(f: (s: string) => T) =>
  (v: string) =>
    parseTextArray(v).map((s) => (s === null ? null : f(s)));

const PARSERS: Record<number, (v: string) => unknown> = {
  [OID.INT8]: parseInt8,
  [OID.NUMERIC]: parseNumeric,
  [OID.DATE]: parseDate,
  [OID.TIMESTAMP]: parseTimestampAsUtc,
  [OID.INT8_ARRAY]: mapArray(parseInt8),
  [OID.DATE_ARRAY]: mapArray(parseDate),
  [OID.TIMESTAMP_ARRAY]: mapArray(parseTimestampAsUtc),
};

/** Per-pool type set (not the global `pg.types`), so no other `pg` user in the process is affected. */
export const typeParsers = {
  getTypeParser(oid: number, format?: "text" | "binary") {
    if ((format ?? "text") === "text" && PARSERS[oid]) return PARSERS[oid];
    return pg.types.getTypeParser(oid, format ?? "text");
  },
};

// ------------------------------------------------------------------------------------------ errors

/** The database could not be reached or no client was free within DB_ACQUIRE_TIMEOUT_MS. Answered with 503. */
export class DbUnavailableError extends Error {
  readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "DbUnavailableError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** A pool query (or a nested `withTx`) was issued while a transaction of the same async context was open. */
export class PoolQueryInsideTransactionError extends Error {
  constructor(what: string) {
    super(`${what} inside withTx: use the transaction's tx.query (a pool query runs outside the transaction)`);
    this.name = "PoolQueryInsideTransactionError";
  }
}

/**
 * COMMIT itself failed on a constraint that is checked at commit time: the deferred pairing keys
 * (`voter_status_election_voter_fkey`, `tps_checkins_election_voter_fkey`, both DEFERRABLE INITIALLY DEFERRED)
 * raise 23503 there, not at the statement that broke them. The transaction is rolled back by the server.
 * Carries the server error's SQLSTATE, constraint and table; mapped to 409 by src/server/http/errors.ts.
 */
export class CommitConstraintError extends Error {
  readonly code: string;
  readonly constraint?: string;
  readonly table?: string;
  constructor(cause: unknown) {
    const c = cause as { code?: string; constraint?: string; table?: string; message?: string };
    super(`commit refused by constraint ${c.constraint ?? "(unknown)"}: ${c.message ?? String(cause)}`, { cause });
    this.name = "CommitConstraintError";
    this.code = c.code ?? "23000";
    this.constraint = c.constraint;
    this.table = c.table;
  }
}

/** SQLSTATE of a server-side error, if `e` is one. */
export function sqlState(e: unknown): string | undefined {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/**
 * A statement got no answer within DB_QUERY_TIMEOUT_MS, usually because it waits for a lock. Thrown inside a `withTx`
 * callback it means nothing was committed; thrown by the COMMIT itself it leaves the outcome open.
 */
export const isQueryTimeout = (e: unknown) => e instanceof Error && e.message === "Query read timeout";

/** 40P01 deadlock_detected, 40001 serialization_failure: the transaction may be retried as a whole. */
export const isRetryableConflict = (e: unknown) => {
  const s = sqlState(e);
  return s === "40P01" || s === "40001";
};

const TRANSIENT_STATES = new Set(["53300", "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006"]);
const TRANSIENT_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE"]);

/** Errors of obtaining a connection that a later attempt can overcome (and that mean "unavailable", not "bug"). */
export function isTransientConnectError(e: unknown): boolean {
  if (e instanceof AcquireTimeout) return true;
  const s = sqlState(e);
  if (s && TRANSIENT_STATES.has(s)) return true;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  const msg = e instanceof Error ? e.message : "";
  return /timeout exceeded when trying to connect|Connection terminated|connection timeout|max client connections|too many clients|remaining connection slots/i.test(msg);
}

class AcquireTimeout extends Error {
  constructor(ms: number) {
    super(`no database client became available within ${ms} ms`);
    this.name = "AcquireTimeout";
  }
}

// ------------------------------------------------------------------------------------------ the pool

const KEY = Symbol.for("pemira.db.pool");
const CREATED = Symbol.for("pemira.db.poolsCreated");
const ALS = Symbol.for("pemira.db.txContext");
type TxContext = { tx: Tx };
type GlobalWithPool = typeof globalThis & {
  [KEY]?: Pool;
  [CREATED]?: number;
  [ALS]?: AsyncLocalStorage<TxContext>;
};
const g = globalThis as GlobalWithPool;
/** Kept on globalThis like the pool: Next may bundle this module into several route chunks of one process. */
const txContext: AsyncLocalStorage<TxContext> = (g[ALS] ??= new AsyncLocalStorage<TxContext>());

/**
 * The one pool of the process. On `globalThis`, so `next dev` hot reload, which re-evaluates this module, reuses
 * it instead of opening a second one (with PGlite's single backend a second pool would only queue behind the
 * first). Registered with `attachDatabasePool` so a Vercel function instance stays alive long enough to close
 * idle connections (a no-op outside Vercel).
 */
export function getPool(): Pool {
  const existing = g[KEY];
  if (existing) return existing;
  const env = getServerEnv();
  const pool = new Pool({
    ...databaseConnection(env.DATABASE_URL),
    max: env.DB_POOL_MAX,
    types: typeParsers,
    // Client-side timeout of each query (the transaction pooler does not carry statement_timeout).
    query_timeout: env.DB_QUERY_TIMEOUT_MS,
    // Backstop for a waiter abandoned by `acquire` (it enforces the budget itself, see below).
    connectionTimeoutMillis: env.DB_ACQUIRE_TIMEOUT_MS,
    idleTimeoutMillis: 10_000,
    allowExitOnIdle: true,
    application_name: "pemira-next",
  });
  // A checked-out client whose connection drops between two statements emits "error" as well, and pg-pool listens only
  // while a client is idle: unheard, it would be an uncaught exception that ends the process and every other request in
  // it. Nothing to do here: the client's next statement fails, and the pool drops the client when it is released.
  pool.on("connect", (client) => {
    client.on("error", () => {});
  });
  // An idle client whose connection drops (database restart, `pnpm db:unstick`, pooler recycling) emits
  // "error" on the pool; without a listener that is an uncaught exception that ends the process.
  // pg discards the broken client and opens a new one on the next query.
  pool.on("error", (err) => {
    console.error(`[db] idle client error: ${err.message}`);
  });
  attachDatabasePool(pool);
  g[KEY] = pool;
  g[CREATED] = (g[CREATED] ?? 0) + 1;
  return pool;
}

/** How many pools this process has created (diagnostics and tests: must stay 1). */
export function poolsCreated(): number {
  return g[CREATED] ?? 0;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds a client should wait before retrying after a 503 for an unavailable database. */
export function retryAfterSeconds(): number {
  return Math.max(1, Math.ceil(getServerEnv().DB_ACQUIRE_TIMEOUT_MS / 1000));
}

function connectWithin(pool: Pool, ms: number): Promise<PoolClient> {
  return new Promise<PoolClient>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new AcquireTimeout(ms));
    }, ms);
    pool.connect().then(
      (client) => {
        if (settled) client.release(); // the caller gave up: hand the client straight back
        else {
          settled = true;
          clearTimeout(timer);
          resolve(client);
        }
      },
      (err: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * A client from the pool within DB_ACQUIRE_TIMEOUT_MS. A fast failure (connection refused, the pooler's client
 * limit) is retried with exponential backoff and full jitter while the budget lasts; waiting for a busy pool
 * uses the rest of the budget in one wait. Never hangs: past the budget it throws `DbUnavailableError`.
 */
export async function acquire(): Promise<PoolClient> {
  const pool = getPool();
  const budget = getServerEnv().DB_ACQUIRE_TIMEOUT_MS;
  const deadline = Date.now() + budget;
  let last: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      return await connectWithin(pool, remaining);
    } catch (e) {
      if (!isTransientConnectError(e)) throw e;
      last = e;
    }
    const backoff = Math.random() * Math.min(1000, 25 * 2 ** attempt);
    if (Date.now() + backoff >= deadline) break;
    await sleep(backoff);
  }
  const reason = last instanceof Error ? last.message : "unknown";
  throw new DbUnavailableError(`database unavailable: ${reason}`, retryAfterSeconds(), { cause: last });
}

/** An error with which the server ends the session (57P01 terminated by an administrator, a restart, a crash). */
const endsSession = (e: unknown) =>
  /^57P0[1-5]$/.test(sqlState(e) ?? "") || ["FATAL", "PANIC"].includes((e as { severity?: string } | null)?.severity ?? "");

/**
 * A server error leaves the connection usable unless the server ends the session with it, and so does a refusal the
 * application itself decided (`ApiError`); anything else (query read timeout, socket error, a bug) does not.
 */
const connectionIsSuspect = (e: unknown) =>
  endsSession(e) || (sqlState(e) === undefined && !(e instanceof CommitConstraintError) && !(e instanceof ApiError));

// ------------------------------------------------------------------------------------------ queries

export type Params = readonly unknown[];

function assertNoOpenTransaction(what: string) {
  if (txContext.getStore()) throw new PoolQueryInsideTransactionError(what);
}

/** One statement on a pooled client, outside any transaction. Refused inside `withTx`. */
export async function query<R extends QueryResultRow = QueryResultRow>(text: string, params: Params = []): Promise<QueryResult<R>> {
  assertNoOpenTransaction("query()");
  const client = await acquire();
  try {
    const r = await client.query<R>({ text, values: params as unknown[] });
    client.release();
    return r;
  } catch (e) {
    client.release(connectionIsSuspect(e) ? (e as Error) : undefined);
    throw e;
  }
}

/** The transaction handed to `withTx` callbacks: its client, and the ledger that enforces the lock order. */
export class Tx {
  readonly locks = new LockLedger();
  #client: PoolClient;
  #open = true;
  #failedStatement = false;
  constructor(client: PoolClient) {
    this.#client = client;
  }
  async query<R extends QueryResultRow = QueryResultRow>(text: string, params: Params = []): Promise<QueryResult<R>> {
    if (!this.#open) throw new Error("transaction is finished: tx.query after withTx returned");
    try {
      return await this.#client.query<R>({ text, values: params as unknown[] });
    } catch (e) {
      if (connectionIsSuspect(e)) this.#failedStatement = true;
      throw e;
    }
  }
  /** @internal A statement got no answer from the server, whatever error the callback made of that. */
  get suspect(): boolean {
    return this.#failedStatement;
  }
  /** @internal */
  close() {
    this.#open = false;
  }
}

export type TxOptions = {
  isolation?: "read committed" | "repeatable read" | "serializable";
  readOnly?: boolean;
  /** Run the whole callback once more after a deadlock or serialization failure (`retryOnConflict`). */
  retry?: boolean;
};

async function runTx<T>(fn: (tx: Tx) => Promise<T>, opts: TxOptions): Promise<T> {
  assertNoOpenTransaction("withTx()");
  const client = await acquire();
  const tx = new Tx(client);
  let begun = false;
  try {
    const mode = [opts.isolation ? `ISOLATION LEVEL ${opts.isolation.toUpperCase()}` : "", opts.readOnly ? "READ ONLY" : ""].filter(Boolean).join(" ");
    await client.query(mode ? `BEGIN ${mode}` : "BEGIN");
    begun = true;
    const result = await txContext.run({ tx }, () => fn(tx));
    try {
      await client.query("COMMIT");
    } catch (e) {
      // A deferred constraint (class 23) checked at commit: the server has already rolled back.
      if (sqlState(e)?.startsWith("23")) throw new CommitConstraintError(e);
      throw e;
    }
    tx.close();
    client.release();
    return result;
  } catch (e) {
    tx.close();
    let destroy = connectionIsSuspect(e) || tx.suspect;
    if (begun && !destroy) {
      try {
        await client.query("ROLLBACK");
      } catch {
        destroy = true;
      }
    }
    // A suspect connection is destroyed, never reused: the server rolls its transaction back when it goes.
    client.release(destroy ? (e instanceof Error ? e : new Error(String(e))) : undefined);
    throw e;
  }
}

/**
 * One transaction on one client. Commits when `fn` resolves, rolls back when it throws (the error is rethrown),
 * and always releases the client. Every statement of the transaction must use the `tx` passed to `fn`.
 */
export function withTx<T>(fn: (tx: Tx) => Promise<T>, opts: TxOptions = {}): Promise<T> {
  return opts.retry ? retryOnConflict(() => runTx(fn, opts)) : runTx(fn, opts);
}

/**
 * The one retry of the plan: run `fn` again, once, if it failed with a deadlock (40P01) or a serialization
 * failure (40001). A safety net, not the mechanism: the lock order is what prevents deadlocks.
 * `fn` must be a whole transaction (it is re-run from the start).
 */
export async function retryOnConflict<T>(fn: () => Promise<T>, onRetry?: (e: unknown) => void): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isRetryableConflict(e)) throw e;
    onRetry?.(e);
    await sleep(5 + Math.random() * 20);
    return fn();
  }
}

/** True while the current async context is inside `withTx` (diagnostics and guards). */
export const inTransaction = () => txContext.getStore() !== undefined;
