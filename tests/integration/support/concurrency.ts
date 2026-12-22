/**
 * Deterministic concurrency for the locking suites (plan "Verification" 5; steps 22, 23, 28, 31). Docker only:
 * PGlite has one backend, so nothing ever waits there.
 *
 * `interleave(first, second)` runs `first` up to its barrier, where it holds its locks, starts `second`, watches
 * whether PostgreSQL makes it wait, then lets `first` finish. Nothing depends on sleeping long enough: progress is
 * read from the operations themselves and from `pg_stat_activity`.
 */
import type { Client } from "pg";

export type Gate = { opened: Promise<void>; open: () => void };

export function gate(): Gate {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

/** Resolves for all callers once `n` of them have arrived. */
export function barrier(n: number): () => Promise<void> {
  const g = gate();
  let arrived = 0;
  return () => {
    if (++arrived >= n) g.open();
    return g.opened;
  };
}

/** An operation that calls `atBarrier` while it holds the locks under test. */
export type Operation = (atBarrier: () => Promise<void>) => Promise<unknown>;
export type Outcome = PromiseSettledResult<unknown>;

const waiting = async (observer: Client) =>
  (
    await observer.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'",
    )
  ).rows[0].n;

/** Wait until `n` sessions of this database queue for a lock; fails after `timeoutMs`. */
export async function untilWaiting(observer: Client, n = 1, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while ((await waiting(observer)) < n) {
    if (Date.now() > end) throw new Error(`no ${n} session(s) waiting for a lock within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

export async function interleave(observer: Client, first: Operation, second: Operation): Promise<{ first: Outcome; second: Outcome; secondWaited: boolean }> {
  const reached = gate();
  const release = gate();
  const settle = (p: Promise<unknown>): Promise<Outcome> =>
    p.then(
      (value) => ({ status: "fulfilled", value }),
      (reason: unknown) => ({ status: "rejected", reason }),
    );
  const a = settle(
    first(() => {
      reached.open();
      return release.opened;
    }),
  );
  // An operation that fails before its barrier has settled instead.
  await Promise.race([reached.opened, a]);
  let done = false;
  const b = settle(second(() => Promise.resolve())).finally(() => (done = true));
  let secondWaited = false;
  const end = Date.now() + 10_000;
  while (!done && !secondWaited) {
    if (Date.now() > end) throw new Error("the second operation neither finished nor waited for a lock");
    secondWaited = (await waiting(observer)) > 0;
    if (!secondWaited) await new Promise((r) => setTimeout(r, 2));
  }
  release.open();
  return { first: await a, second: await b, secondWaited };
}
