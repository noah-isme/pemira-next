import "server-only";
import { getServerEnv } from "@/env/server";
import { DbUnavailableError, query, withTx, type Tx } from "../db";
import { ApiError, toErrorResponse } from "../http/errors";

/**
 * The pooler-specific cases (plan "Databases"): the app's own data access (src/server/db.ts) on DATABASE_URL, through the
 * transaction-mode pooler. Run by `pnpm test:pooler` from a workstation and by POST /api/preview/checks from inside a
 * deployed function. Everything they write is rolled back or temporary. The caller applies the voting rules first
 * (./voting-rules.mjs).
 */

const ROWS = 20_000;
const BATCH = 1_000;

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

/** An ApiError, because src/server/db.ts sends ROLLBACK and keeps the connection for a refusal the application itself decided. */
class Rollback extends ApiError {
  constructor() {
    super(409, "PROBE_ROLLBACK", "rolled back on purpose");
  }
}
/** Runs fn in withTx and rolls back. */
async function rolledBack(fn: (tx: Tx) => Promise<void>) {
  try {
    await withTx(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
  }
}

const one = async <T extends Record<string, unknown>>(q: Tx["query"] | typeof query, sql: string, params: unknown[] = []) => (await q<T>(sql, params)).rows[0];

export const POOLER_CASES: readonly (readonly [name: string, run: () => Promise<string>])[] = [
  [
    "unnamed parameters",
    async () => {
      // More statements than pool clients, interleaved, so the pooler moves them between server connections.
      const n = 60;
      const got = await Promise.all(
        Array.from({ length: n }, (_, i) => one<{ a: number; b: string; c: number }>(query, "SELECT $1::bigint AS a, $2::text AS b, cardinality($3::int[]) AS c", [i, `v${i}`, [i, i]])),
      );
      got.forEach((r, i) => assert(r.a === i && r.b === `v${i}` && r.c === 2, `query ${i} got another query's values`));
      return `${n} parameterised queries`;
    },
  ],
  [
    "a transaction on a checked-out client",
    async () => {
      const seen = await withTx(async (tx) => {
        const pids = new Set<number>();
        await tx.query("CREATE TEMP TABLE pemira_probe (n int) ON COMMIT DROP");
        for (let i = 0; i < 5; i++) {
          await tx.query("INSERT INTO pemira_probe VALUES ($1)", [i]);
          pids.add((await one<{ pid: number }>(tx.query.bind(tx), "SELECT pg_backend_pid() AS pid")).pid);
        }
        const { n } = await one<{ n: number }>(tx.query.bind(tx), "SELECT count(*) AS n FROM pemira_probe");
        return { pids: pids.size, n };
      });
      assert(seen.pids === 1, "one transaction used several server connections");
      assert(seen.n === 5, "the transaction did not see its own writes");
      return "one server connection throughout, own writes visible, committed";
    },
  ],
  [
    "no session state",
    async () => {
      const key = 726_2019_012;
      await withTx(async (tx) => {
        await tx.query("SELECT set_config('pemira.probe', 'set', true), set_config('statement_timeout', '4321ms', true), pg_advisory_xact_lock($1)", [key]);
        await tx.query("CREATE TEMP TABLE pemira_probe (n int) ON COMMIT DROP");
      });
      for (let i = 0; i < 10; i++) {
        await withTx(async (tx) => {
          const r = await one<{ setting: string | null; timeout: string; temp: boolean; locked: boolean; prepared: number }>(
            tx.query.bind(tx),
            `SELECT current_setting('pemira.probe', true) AS setting, current_setting('statement_timeout') AS timeout,
                    to_regclass('pg_temp.pemira_probe') IS NOT NULL AS temp, pg_try_advisory_xact_lock($1) AS locked,
                    (SELECT count(*) FROM pg_prepared_statements WHERE name <> '') AS prepared`,
            [key],
          );
          assert(!r.setting && r.timeout !== "4321ms", "a transaction-local setting outlived its transaction");
          assert(!r.temp, "an ON COMMIT DROP table outlived its transaction");
          assert(r.locked, "a transaction advisory lock outlived its transaction");
          assert(r.prepared === 0, "a named prepared statement exists");
        });
      }
      return "local settings, temporary table and advisory lock end with the transaction; no named statement";
    },
  ],
  [
    "pool exhaustion answered with 503",
    async () => {
      const max = getServerEnv().DB_POOL_MAX;
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let holding = 0;
      let allHeld = () => {};
      const held = new Promise<void>((r) => (allHeld = r));
      const holders = Array.from({ length: max }, () =>
        withTx(async (tx) => {
          await tx.query("SELECT 1");
          if (++holding === max) allHeld();
          await gate;
        }),
      );
      const all = Promise.all(holders);
      try {
        await Promise.race([held, all]);
        const t0 = Date.now();
        const err = await query("SELECT 1").then(
          () => null,
          (e: unknown) => e,
        );
        const ms = Date.now() - t0;
        assert(err instanceof DbUnavailableError, "a query with the pool exhausted did not fail with DbUnavailableError");
        const res = toErrorResponse(err, "pooler-test", () => {});
        assert(res.status === 503 && Number(res.headers.get("retry-after")) >= 1, "the response is not 503 with Retry-After");
        return `503 with Retry-After after ${ms} ms with ${max} client(s) held`;
      } finally {
        release();
        await all;
        await query("SELECT 1"); // the pool serves again
      }
    },
  ],
  [
    `a ${ROWS}-row transaction`,
    async () => {
      const t0 = Date.now();
      // A real table (WAL, index, constraint), created and filled inside a transaction that is rolled back.
      await rolledBack(async (tx) => {
        await tx.query("CREATE TABLE public.pemira_pooler_probe (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, nim text NOT NULL UNIQUE, name text NOT NULL)");
        for (let i = 0; i < ROWS; i += BATCH) {
          const ids = Array.from({ length: BATCH }, (_, j) => String(i + j).padStart(10, "0"));
          await tx.query("INSERT INTO public.pemira_pooler_probe (nim, name) SELECT n, 'Pemilih ' || n FROM unnest($1::text[]) n", [ids]);
        }
        const { n } = await one<{ n: number }>(tx.query.bind(tx), "SELECT count(*) AS n FROM public.pemira_pooler_probe");
        assert(n === ROWS, `expected ${ROWS} rows, found ${n}`);
      });
      const ms = Date.now() - t0;
      const { gone } = await one<{ gone: boolean }>(query, "SELECT to_regclass('public.pemira_pooler_probe') IS NULL AS gone");
      assert(gone, "the probe table survived the rollback");
      return `${ROWS / BATCH} statements in ${ms} ms, rolled back`;
    },
  ],
];

export type CaseResult = { name: string; ms: number } & ({ ok: true; detail: string } | { ok: false; error: string });

/** Runs every case, whatever the others did. `describe` turns an error into text that is safe to show. */
export async function runPoolerCases(describe: (e: unknown) => string, onResult: (r: CaseResult) => void = () => {}): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const [name, run] of POOLER_CASES) {
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    let r: CaseResult;
    try {
      const detail = await run();
      r = { name, ms: ms(), ok: true, detail };
    } catch (e) {
      r = { name, ms: ms(), ok: false, error: describe(e) };
    }
    results.push(r);
    onResult(r);
  }
  return results;
}
