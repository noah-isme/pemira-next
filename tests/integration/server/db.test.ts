/**
 * src/server/db.ts on the suite's engine: type parsers against a golden, transactions, the guard against a
 * pool query inside withTx, the 503 mapping of an exhausted pool, the retry of a deadlock, the query timeout.
 */
// Budgets for this file (read when the env is first parsed, i.e. at the first pool use below).
process.env.DB_ACQUIRE_TIMEOUT_MS = "600";
process.env.DB_QUERY_TIMEOUT_MS = "2000";
process.env.DB_POOL_MAX = "3";

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { IdMap, normalizeValue } from "../../contract/lib/normalize";
import type { RecordedStep } from "../../contract/lib/types";
import { testDb } from "../support/db";

const db = await import("@/server/db");
const http = await import("@/server/http");
const { acquire, DbUnavailableError, getPool, numericToNumber, PoolQueryInsideTransactionError, query, retryOnConflict, withTx } = db;
const engine = testDb().engine;
const golden = (id: string) =>
  JSON.parse(readFileSync(path.join(__dirname, "../../contract/golden/steps", `${id}.json`), "utf8")) as RecordedStep;
const normalize = (body: unknown) => normalizeValue(body, { ids: new IdMap() });

afterAll(async () => {
  await getPool().query("DROP TABLE IF EXISTS it_tx_probe");
});

describe("type parsers", () => {
  test("a fixture with a date, a timestamp without zone, a large id and a numeric value serialises like the golden", async () => {
    // The shape of GET /admin/tps/{tpsID} (golden admin.tps.get), built from typed SQL values, plus the
    // numeric `stats.percentage` of admin.candidates.get.seeded.
    const r = await query(`SELECT 1003::bigint AS id, 'TPS-09'::text AS code, 'TPS Skenario'::text AS name, 'Gedung Uji'::text AS location,
             150::int AS capacity, true AS is_active, time '08:00:00' AS open_time, time '16:00:00' AS close_time,
             'PIC Uji'::text AS pic_name, '080000000009'::text AS pic_phone, 'catatan uji'::text AS notes, false AS has_active_qr,
             now() AS created_at, localtimestamp AS updated_at, date '2026-12-21' AS voting_date,
             0::numeric(5,2) AS percentage, 0::bigint AS total_votes`);
    const row = r.rows[0];
    expect(typeof row.id).toBe("number"); // int8 -> number, not string
    expect(row.updated_at).toBeInstanceOf(Date); // timestamp without zone -> Date (UTC)
    expect(row.voting_date).toBe("2026-12-21"); // date stays the calendar date
    expect(row.percentage).toBe("0.00"); // numeric stays exact text until a column converts it
    const { voting_date, percentage, total_votes, ...tps } = row;
    const body = await http.ok(tps).json();
    // admin.tps.get is one of Go's bare payloads (`response.JSON`); compare the payload:
    expect(normalize((body as { data: unknown }).data)).toEqual(golden("admin.tps.get").body);
    expect(normalize({ total_votes, percentage: numericToNumber(percentage) })).toEqual((golden("admin.candidates.get.seeded").body as { stats: unknown }).stats);
    expect(normalize({ voting_date })).toEqual({ voting_date: "<ts>" });
  });

  test("timestamp without time zone is read as UTC and date as text whatever the session TimeZone", async () => {
    const r = await withTx(async (tx) => {
      await tx.query("SET LOCAL TimeZone = 'Asia/Jakarta'");
      return tx.query(`SELECT timestamp '2026-12-21 16:59:59.123456' AS t, date '2026-12-21' AS d,
                              timestamptz '2026-12-21 23:59:59+07' AS tz, ARRAY[timestamp '2026-01-01 00:00:00']::timestamp[] AS ta,
                              ARRAY[1, 9007199254740991]::bigint[] AS ia, ARRAY[date '2026-02-03', NULL]::date[] AS da`);
    });
    const row = r.rows[0];
    expect((row.t as Date).toISOString()).toBe("2026-12-21T16:59:59.123Z");
    expect(row.d).toBe("2026-12-21");
    expect((row.tz as Date).toISOString()).toBe("2026-12-21T16:59:59.000Z");
    expect((row.ta as Date[])[0].toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(row.ia).toEqual([1, 9007199254740991]);
    expect(row.da).toEqual(["2026-02-03", null]);
  });

  test("an int8 beyond 2^53 is an error, not a silently rounded id", async () => {
    await expect(query("SELECT 9007199254740993::bigint AS n")).rejects.toThrow(/outside the safe integer range/);
  });
});

describe("withTx", () => {
  test("commits on success, rolls back on throw, and releases its client both times", async () => {
    await query("CREATE TABLE IF NOT EXISTS it_tx_probe (v int)");
    const pool = getPool();
    await withTx(async (tx) => {
      await tx.query("INSERT INTO it_tx_probe VALUES (1)");
    });
    await expect(
      withTx(async (tx) => {
        await tx.query("INSERT INTO it_tx_probe VALUES (2)");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect((await query<{ v: number }>("SELECT v FROM it_tx_probe ORDER BY v")).rows).toEqual([{ v: 1 }]);
    expect(pool.totalCount - pool.idleCount).toBe(0); // nothing checked out
    // A failing statement (server error) rolls back too and leaves the client reusable.
    await expect(withTx((tx) => tx.query("SELECT * FROM no_such_table"))).rejects.toMatchObject({ code: "42P01" });
    expect(pool.totalCount - pool.idleCount).toBe(0);
    expect((await query("SELECT 1 AS one")).rows[0].one).toBe(1);
  });

  /** How many clients the pool threw away while `run` ran. */
  async function discarded(run: () => Promise<unknown>): Promise<number> {
    const pool = getPool();
    let n = 0;
    const count = (error: unknown) => void (error && n++); // released with an error: destroyed, not kept
    pool.on("release", count);
    try {
      await run();
    } finally {
      pool.off("release", count);
    }
    return n;
  }

  test("a refusal (ApiError) rolls back and keeps its connection; any other error does not", async () => {
    await query("CREATE TABLE IF NOT EXISTS it_tx_probe (v int)");
    await query("DELETE FROM it_tx_probe");
    const refuse = (error: Error) =>
      expect(
        withTx(async (tx) => {
          await tx.query("INSERT INTO it_tx_probe VALUES (7)");
          throw error;
        }),
      ).rejects.toBe(error);
    expect(
      await discarded(async () => {
        for (let i = 0; i < 5; i++) await refuse(http.conflict("REFUSED", "x"));
      }),
    ).toBe(0);
    expect((await query("SELECT 1 FROM it_tx_probe")).rows).toEqual([]);
    expect(await discarded(() => refuse(new Error("bug")))).toBe(1);
  });

  test("a refusal whose rollback fails, or that stands for an unanswered statement, gives the connection up", async () => {
    const client = await acquire();
    const proto = Object.getPrototypeOf(client) as { query: (...a: unknown[]) => unknown };
    client.release();
    const send = proto.query;
    const failing = (statement: string) =>
      vi.spyOn(proto, "query").mockImplementation(function (this: unknown, ...a: unknown[]) {
        const text = typeof a[0] === "string" ? a[0] : (a[0] as { text: string }).text;
        return text === statement ? Promise.reject(new Error("Query read timeout")) : send.apply(this, a);
      });
    const refusal = http.serviceUnavailable(1);
    try {
      failing("ROLLBACK");
      expect(await discarded(() => expect(withTx(async () => Promise.reject(refusal))).rejects.toBe(refusal))).toBe(1);
      vi.restoreAllMocks();
      failing("SELECT 'slow'");
      const busy = () => withTx((tx) => tx.query("SELECT 'slow'").catch(() => Promise.reject(refusal)));
      expect(await discarded(() => expect(busy()).rejects.toBe(refusal))).toBe(1);
    } finally {
      vi.restoreAllMocks();
    }
    expect((await query("SELECT 1 AS one")).rows[0].one).toBe(1);
  });

  test("a second pool query inside withTx is refused (query() and a nested withTx)", async () => {
    await expect(withTx(async () => query("SELECT 1"))).rejects.toBeInstanceOf(PoolQueryInsideTransactionError);
    await expect(withTx(async () => withTx(async () => 1))).rejects.toBeInstanceOf(PoolQueryInsideTransactionError);
    // ...and the refusal rolled the outer transaction back and released its client
    expect(getPool().totalCount - getPool().idleCount).toBe(0);
    // tx.query after the transaction ended is refused
    let leaked: { query: (s: string) => Promise<unknown> } | undefined;
    await withTx(async (tx) => {
      leaked = tx;
    });
    await expect(leaked!.query("SELECT 1")).rejects.toThrow(/transaction is finished/);
  });

  test("retryOnConflict runs the transaction once more after 40P01/40001 and only once", async () => {
    let calls = 0;
    const conflict = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    expect(await retryOnConflict(async () => (++calls === 1 ? Promise.reject(conflict) : "ok"))).toBe("ok");
    expect(calls).toBe(2);
    calls = 0;
    await expect(retryOnConflict(async () => (++calls, Promise.reject(Object.assign(new Error("x"), { code: "40001" }))))).rejects.toThrow("x");
    expect(calls).toBe(2);
    calls = 0;
    await expect(retryOnConflict(async () => (++calls, Promise.reject(Object.assign(new Error("y"), { code: "23505" }))))).rejects.toThrow("y");
    expect(calls).toBe(1);
  });
});

describe("pool exhaustion and the 503 mapping", () => {
  test("with every client checked out, a request gets 503 with Retry-After within the acquisition timeout", async () => {
    const held = await Promise.all([acquire(), acquire(), acquire()]); // DB_POOL_MAX = 3
    try {
      const handler = http.route(async () => http.ok(await withTx((tx) => tx.query("SELECT 1"))));
      const t0 = Date.now();
      const orig = console.error;
      console.error = () => {};
      let res: Response;
      try {
        res = await handler(new Request("http://localhost/api/v1/probe"));
      } finally {
        console.error = orig;
      }
      const elapsed = Date.now() - t0;
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("1");
      expect(await res.json()).toEqual({ code: "SERVICE_UNAVAILABLE", message: "Layanan sedang sibuk. Coba lagi sebentar lagi." });
      expect(elapsed).toBeGreaterThanOrEqual(550);
      expect(elapsed).toBeLessThan(600 + 400); // the 600 ms budget plus scheduling slack, never a hang
      await expect(query("SELECT 1")).rejects.toBeInstanceOf(DbUnavailableError);
    } finally {
      held.forEach((c) => c.release());
    }
    // the abandoned waiters did not keep clients: the pool serves again at once
    expect((await query("SELECT 2 AS two")).rows[0].two).toBe(2);
  });

  test("an unreachable database is 503 too, after retries with backoff, within the budget", async () => {
    const { Pool } = await import("pg");
    // Drive acquire() against a pool for a closed port by swapping the global pool for the duration.
    const key = Symbol.for("pemira.db.pool");
    const g = globalThis as Record<symbol, unknown>;
    const real = g[key];
    const dead = new Pool({ connectionString: "postgres://postgres:x@127.0.0.1:9/none", max: 1 });
    dead.on("error", () => {});
    g[key] = dead;
    try {
      const t0 = Date.now();
      await expect(query("SELECT 1")).rejects.toMatchObject({ name: "DbUnavailableError", retryAfterSeconds: 1 });
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      g[key] = real;
      await dead.end();
    }
  });
});

describe.skipIf(engine === "pglite")("Docker only: real conflicts and timeouts", () => {
  test("a real deadlock between two transactions is retried once and both complete", async () => {
    await query("CREATE TABLE IF NOT EXISTS it_deadlock (id int PRIMARY KEY, v int)");
    await query("INSERT INTO it_deadlock VALUES (1, 0), (2, 0) ON CONFLICT DO NOTHING");
    let release!: () => void;
    const bothLocked = new Promise<void>((r) => (release = r));
    let locked = 0;
    const retries: string[] = [];
    const tx = (first: number, second: number) =>
      retryOnConflict(
        () =>
          withTx(async (t) => {
            await t.query("UPDATE it_deadlock SET v = v + 1 WHERE id = $1", [first]);
            if (++locked === 2) release();
            await bothLocked;
            await t.query("UPDATE it_deadlock SET v = v + 1 WHERE id = $1", [second]);
          }),
        (e) => retries.push((e as { code: string }).code),
      );
    await Promise.all([tx(1, 2), tx(2, 1)]);
    expect(retries).toEqual(["40P01"]);
    const rows = (await query<{ v: number }>("SELECT v FROM it_deadlock ORDER BY id")).rows;
    expect(rows).toEqual([{ v: 2 }, { v: 2 }]);
  });

  test("a connection the server ends inside a transaction fails that transaction only, not the process", async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    const others = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException").on("uncaughtException", onUncaught);
    try {
      const outcome = withTx(async (tx) => {
        const { pid } = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0];
        await getPool().query("SELECT pg_terminate_backend($1)", [pid]); // another client of the pool
        await new Promise((r) => setTimeout(r, 200)); // the client hears of it between two statements
        await tx.query("SELECT 1");
      });
      await expect(outcome).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
      expect((await query("SELECT 1 AS n")).rows).toEqual([{ n: 1 }]);
    } finally {
      process.removeAllListeners("uncaughtException");
      for (const l of others) process.on("uncaughtException", l);
    }
  });

  test("a client whose session the server ended is not handed to the next request", async () => {
    // As many as the pool holds, so that the others wait for exactly these clients.
    const ended = Array.from({ length: 3 }, () => query("SELECT pg_terminate_backend(pg_backend_pid())"));
    const waiting = Array.from({ length: 3 }, (_, i) => query<{ n: number }>("SELECT $1::int AS n", [i]));
    expect((await Promise.allSettled(ended)).map((r) => (r.status === "rejected" ? (r.reason as { code?: string }).code : "ok"))).toEqual(["57P01", "57P01", "57P01"]);
    expect((await Promise.all(waiting)).map((r) => r.rows[0].n)).toEqual([0, 1, 2]);
  });

  test("the client-side query timeout ends a slow query and the broken client is discarded", async () => {
    const t0 = Date.now();
    await expect(withTx((tx) => tx.query("SELECT pg_sleep(5)"))).rejects.toThrow(/Query read timeout/);
    expect(Date.now() - t0).toBeLessThan(3500);
    expect((await query("SELECT 3 AS three")).rows[0].three).toBe(3);
  });
});
