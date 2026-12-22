/**
 * src/server/auth/throttle.ts on `auth_throttle` (plan step 14), PGlite and Docker; the parallel-connection
 * cases only on Docker (PGlite has one backend, so nothing there ever runs concurrently).
 * Hash computations are counted by the password module's instrumentation (`scryptComputations`).
 */
process.env.DB_POOL_MAX = "10";
import pg from "pg";
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { testDb } from "../support/db";
import { loadTargetSeed } from "../support/seed";

const throttle = await import("@/server/auth/throttle");
const { scryptComputations } = await import("@/server/auth/password");
const { query } = await import("@/server/db");
const { withClock, manualClock } = await import("@/server/clock");
const { ApiError, toErrorResponse } = await import("@/server/http/errors");
type Config = import("@/server/auth/throttle").ThrottleConfig;

const engine = testDb().engine;
const N = 5;
const CONFIG: Config = {
  pair: { limit: N, windowSeconds: 900 },
  identifier: { limit: 12, windowSeconds: 86_400 },
  ip: { limit: 20, windowSeconds: 60 },
  hashCapPerMinute: 30,
};
const USERNAMES = Object.values(TARGET_SEED.accounts).map((a) => a.username);
const STUDENT = TARGET_SEED.accounts.STUDENT.username;
// One second into a minute, so a test's attempts share every window unless the test moves the clock.
const T0 = new Date("2026-12-22T01:00:01.000Z");

type Account = { id: number; password_hash: string | null };
const findAccount = async (identifier: string): Promise<Account | null> =>
  (await query<Account>(`SELECT id, password_hash FROM public.user_accounts WHERE username = $1`, [identifier])).rows[0] ?? null;

type Outcome = { status: number; code: string; retryAfter: string | null } | { outcome: string };
async function attempt(identifier: string, ip: string, password = "wrong-password", config = CONFIG): Promise<Outcome> {
  try {
    const r = await throttle.attemptPassword({ action: "signin", identifier, ip, password, findAccount, config });
    return { outcome: r.outcome };
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    const res = toErrorResponse(e, "test");
    return { status: res.status, code: ((await res.json()) as { code: string }).code, retryAfter: res.headers.get("retry-after") };
  }
}
const tally = (rs: Outcome[]) => {
  const t: Record<string, number> = {};
  for (const r of rs) {
    const k = "outcome" in r ? r.outcome : `${r.status} ${r.code}`;
    t[k] = (t[k] ?? 0) + 1;
  }
  return t;
};
async function counter(bucket: string, key: string): Promise<number> {
  const r = await query<{ n: number }>(`SELECT coalesce(sum(count), 0)::int AS n FROM public.auth_throttle WHERE bucket = $1 AND key = $2`, [bucket, key]);
  return r.rows[0].n;
}

beforeAll(async () => {
  await loadTargetSeed();
  await query(
    `INSERT INTO public.user_accounts (username, full_name, role, password_hash) VALUES ('nopass.fixture', 'Tanpa Sandi', 'STUDENT', NULL)`,
  );
});
beforeEach(async () => {
  await query(`DELETE FROM public.auth_throttle`);
});

describe("burst on one (identifier, IP)", () => {
  test(`limit N=${N}: a burst of 5N parallel wrong-password attempts computes at most N hashes; the rest get 429 with Retry-After`, async () => {
    const before = scryptComputations();
    const rs = await withClock(T0, () => Promise.all(Array.from({ length: 5 * N }, () => attempt(STUDENT, "10.0.0.1"))));
    const hashes = scryptComputations() - before;
    expect(hashes).toBeLessThanOrEqual(N);
    expect(hashes).toBe(N); // each allowed attempt did verify
    expect(tally(rs)).toEqual({ wrong_password: N, "429 RATE_LIMIT_EXCEEDED": 4 * N });
    for (const r of rs) if ("status" in r) expect(Number(r.retryAfter)).toBe(899); // pair window end, 1 s into it
  });

  test("an unknown identifier and an account without a password compute no hash at all, and are still counted", async () => {
    const before = scryptComputations();
    const unknown = await withClock(T0, () => Promise.all(Array.from({ length: 2 * N }, () => attempt("9999999999", "10.0.0.2"))));
    const nopass = await withClock(T0, () => Promise.all(Array.from({ length: 2 * N }, () => attempt("nopass.fixture", "10.0.0.3", "anything"))));
    expect(scryptComputations() - before).toBe(0);
    expect(tally(unknown)).toEqual({ unknown_identifier: N, "429 RATE_LIMIT_EXCEEDED": N });
    expect(tally(nopass)).toEqual({ no_password: N, "429 RATE_LIMIT_EXCEEDED": N });
    expect(await counter("hash.global", "*")).toBe(0);
  });

  test("the right password passes within the limit (and needs no rehash at the current parameters)", async () => {
    expect(await withClock(T0, () => attempt(STUDENT, "10.0.0.4", FIXTURE_PASSWORD))).toEqual({ outcome: "ok" });
  });
});

describe("global hashing cap", () => {
  test("cap M=10 per minute: a distributed burst (40 addresses, 6 accounts) computes at most M hashes, the rest 503 with Retry-After", async () => {
    const M = 10;
    const cfg: Config = { ...CONFIG, ip: { limit: 9, windowSeconds: 60 }, hashCapPerMinute: M };
    const before = scryptComputations();
    const rs = await withClock(T0, () =>
      Promise.all(Array.from({ length: 40 }, (_, i) => attempt(USERNAMES[i % USERNAMES.length], `10.1.0.${i}`, "wrong-password", cfg))),
    );
    expect(scryptComputations() - before).toBeLessThanOrEqual(M);
    expect(scryptComputations() - before).toBe(M);
    expect(tally(rs)).toEqual({ wrong_password: M, "503 AUTH_BUSY": 40 - M });
    for (const r of rs) if ("status" in r) expect(r.retryAfter).toBe("59");
    // the next minute has a fresh allowance
    expect(await withClock(new Date(T0.getTime() + 60_000), () => attempt(STUDENT, "10.1.1.1", FIXTURE_PASSWORD, cfg))).toEqual({ outcome: "ok" });
  });

  test("the per-IP limit must be lower than the cap (checked for code-built configurations as at start-up)", () => {
    expect(() => throttle.assertThrottleConfig({ ...CONFIG, ip: { limit: 30, windowSeconds: 60 }, hashCapPerMinute: 30 })).toThrow(/lower than the global hashing cap/);
    expect(throttle.assertThrottleConfig(CONFIG)).toBe(CONFIG);
  });
});

describe("order of the counters: (identifier, IP), identifier, IP; a refusal stops there", () => {
  test("refused at the pair: the identifier and IP counters are not incremented", async () => {
    await withClock(T0, async () => {
      for (let i = 0; i < N; i++) await attempt(STUDENT, "10.2.0.1");
      expect(await attempt(STUDENT, "10.2.0.1")).toMatchObject({ status: 429, code: "RATE_LIMIT_EXCEEDED" });
    });
    expect(await counter("signin.pair", `${STUDENT}|10.2.0.1`)).toBe(N + 1);
    expect(await counter("signin.identifier", STUDENT)).toBe(N);
    expect(await counter("signin.ip", "10.2.0.1")).toBe(N);
  });

  test("refused at the identifier: the IP counter is not incremented", async () => {
    await withClock(T0, async () => {
      for (let i = 0; i < 12; i++) await attempt(STUDENT, `10.3.0.${i}`);
      expect(await attempt(STUDENT, "10.3.1.1")).toMatchObject({ status: 429, code: "IDENTIFIER_LOCKED" });
    });
    expect(await counter("signin.pair", `${STUDENT}|10.3.1.1`)).toBe(1);
    expect(await counter("signin.identifier", STUDENT)).toBe(13);
    expect(await counter("signin.ip", "10.3.1.1")).toBe(0);
  });

  test("refused at the IP: all three were incremented, the hashing cap was not", async () => {
    const cfg: Config = { ...CONFIG, ip: { limit: 3, windowSeconds: 60 } };
    const rs = await withClock(T0, async () => {
      const out: Outcome[] = [];
      for (const u of USERNAMES.slice(0, 4)) out.push(await attempt(u, "10.4.0.1", "wrong-password", cfg));
      return out;
    });
    expect(rs[3]).toMatchObject({ status: 429, code: "RATE_LIMIT_EXCEEDED" });
    expect(await counter("signin.ip", "10.4.0.1")).toBe(4);
    expect(await counter("signin.identifier", USERNAMES[3])).toBe(1);
    expect(await counter("hash.global", "*")).toBe(3);
  });
});

describe("lock-out", () => {
  test("attempts from a second IP do not lock out the first IP's use of the same identifier", async () => {
    await withClock(T0, async () => {
      const fromB = await Promise.all(Array.from({ length: 10 * N }, () => attempt(STUDENT, "10.5.0.2")));
      expect(tally(fromB)).toEqual({ wrong_password: N, "429 RATE_LIMIT_EXCEEDED": 9 * N });
      expect(await attempt(STUDENT, "10.5.0.1", FIXTURE_PASSWORD)).toEqual({ outcome: "ok" });
    });
    expect(await counter("signin.identifier", STUDENT)).toBe(N + 1); // B's refused attempts never reached it
  });

  test("the identifier-wide lock is cleared by the admin unlock and by nothing else before its window ends", async () => {
    const clock = manualClock(T0);
    await withClock(clock.now, async () => {
      for (let ip = 0; ip < 3; ip++) for (let i = 0; i < 4; i++) await attempt(STUDENT, `10.6.0.${ip}`);
      expect(await attempt(STUDENT, "10.6.1.1")).toMatchObject({ status: 429, code: "IDENTIFIER_LOCKED" });
      expect(await throttle.identifierLocked("signin", STUDENT, CONFIG)).toBe(true);
      // not by the right password, from a fresh address, without any hash
      const before = scryptComputations();
      expect(await attempt(STUDENT, "10.6.1.2", FIXTURE_PASSWORD)).toMatchObject({ status: 429, code: "IDENTIFIER_LOCKED" });
      expect(scryptComputations() - before).toBe(0);
      // not by the pair and IP windows ending
      clock.advance(16 * 60_000);
      expect(await attempt(STUDENT, "10.6.0.0", FIXTURE_PASSWORD)).toMatchObject({ status: 429, code: "IDENTIFIER_LOCKED" });
      // not by pruning ended windows, nor by another identifier's unlock
      await throttle.pruneThrottle(CONFIG);
      await throttle.adminUnlock(TARGET_SEED.accounts.LECTURER.username, 1);
      expect(await attempt(STUDENT, "10.6.1.3", FIXTURE_PASSWORD)).toMatchObject({ status: 429, code: "IDENTIFIER_LOCKED" });
      // the admin unlock clears it, case-insensitively, and writes one audit row naming the admin
      const removed = await throttle.adminUnlock(` ${STUDENT.toUpperCase()} `, 1, "req-unlock");
      expect(removed).toBeGreaterThan(0);
      expect(await throttle.identifierLocked("signin", STUDENT, CONFIG)).toBe(false);
      expect(await attempt(STUDENT, "10.6.1.4", FIXTURE_PASSWORD)).toEqual({ outcome: "ok" });
    });
    const audit = await query(`SELECT actor_account_id, entity_id, request_id FROM public.admin_audit_log WHERE action = 'auth.throttle.unlock' AND request_id = 'req-unlock'`);
    expect(audit.rows).toEqual([{ actor_account_id: 1, entity_id: STUDENT, request_id: "req-unlock" }]);
  });

  test("without an unlock the identifier lock lasts until its window ends", async () => {
    const clock = manualClock(T0);
    await withClock(clock.now, async () => {
      for (let ip = 0; ip < 3; ip++) for (let i = 0; i < 4; i++) await attempt(STUDENT, `10.7.0.${ip}`);
      expect(await attempt(STUDENT, "10.7.1.1")).toMatchObject({ code: "IDENTIFIER_LOCKED" });
      clock.set(new Date("2026-12-22T23:59:59.000Z"));
      expect(await attempt(STUDENT, "10.7.1.2", FIXTURE_PASSWORD)).toMatchObject({ code: "IDENTIFIER_LOCKED" });
      clock.set(new Date("2026-12-23T00:00:00.000Z"));
      expect(await attempt(STUDENT, "10.7.1.3", FIXTURE_PASSWORD)).toEqual({ outcome: "ok" });
    });
  });
});

describe.runIf(engine === "docker")("real concurrency (Docker: separate backends)", () => {
  test("200 increments of one counter from 20 connections return each count from 1 to 200 exactly once", async () => {
    const url = testDb().url;
    const clients = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const c = new pg.Client({ connectionString: url });
        await c.connect();
        return c;
      }),
    );
    try {
      const sql = `INSERT INTO public.auth_throttle (bucket, key, window_start, count, updated_at) VALUES ('t.race', 'k', $1, 1, $1)
                   ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = public.auth_throttle.count + 1 RETURNING count`;
      // 20 connections in parallel, 10 statements each in sequence (one statement in flight per connection)
      const perClient = await Promise.all(
        clients.map(async (c) => {
          const out: number[] = [];
          for (let i = 0; i < 10; i++) out.push((await c.query(sql, [T0])).rows[0].count as number);
          return out;
        }),
      );
      const counts = perClient.flat();
      expect([...counts].sort((a, b) => a - b)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    } finally {
      await Promise.all(clients.map((c) => c.end()));
    }
  });

  test("5N parallel attempts over a pool of 10 connections: at most N hashes, 429 for the rest (N=10)", async () => {
    const cfg: Config = { ...CONFIG, pair: { limit: 10, windowSeconds: 900 }, identifier: { limit: 100, windowSeconds: 86_400 }, ip: { limit: 80, windowSeconds: 60 }, hashCapPerMinute: 100 };
    const before = scryptComputations();
    const rs = await withClock(T0, () => Promise.all(Array.from({ length: 50 }, () => attempt(STUDENT, "10.8.0.1", "wrong-password", cfg))));
    expect(scryptComputations() - before).toBe(10);
    expect(tally(rs)).toEqual({ wrong_password: 10, "429 RATE_LIMIT_EXCEEDED": 40 });
  });

  test("a distributed parallel burst against cap M=8 computes exactly M hashes", async () => {
    const cfg: Config = { ...CONFIG, ip: { limit: 7, windowSeconds: 60 }, hashCapPerMinute: 8 };
    const before = scryptComputations();
    const rs = await withClock(T0, () => Promise.all(Array.from({ length: 48 }, (_, i) => attempt(USERNAMES[i % USERNAMES.length], `10.9.${i}.1`, "wrong-password", cfg))));
    expect(scryptComputations() - before).toBe(8);
    expect(tally(rs)).toEqual({ wrong_password: 8, "503 AUTH_BUSY": 40 });
  });
});
