import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * The injectable clock. Every server decision that depends on the time (phases, voting open/ended, expiries,
 * throttle windows, the UTC+7 day of a vote) reads `now()`, never `new Date()` or `Date.now()` directly, so
 * boundary instants are testable without waiting or faking timers globally.
 *
 * - `withClock(at, fn)` runs `fn` (and everything it awaits) at a fixed or moving instant; scoped by
 *   AsyncLocalStorage, so concurrent tests or requests cannot see each other's clock.
 * - Outside `withClock` it is the system clock.
 * SQL that compares with the database's own `now()` must pass `now()` as a parameter instead.
 */
type ClockFn = () => Date;
const KEY = Symbol.for("pemira.clock");
const g = globalThis as typeof globalThis & { [KEY]?: AsyncLocalStorage<ClockFn> };
const store: AsyncLocalStorage<ClockFn> = (g[KEY] ??= new AsyncLocalStorage<ClockFn>());

export function now(): Date {
  const f = store.getStore();
  return f ? f() : new Date();
}

/** Run `fn` with `now()` answering `at` (a fixed instant) or calling `at` (a moving clock). */
export function withClock<T>(at: Date | ClockFn, fn: () => T): T {
  const f: ClockFn = typeof at === "function" ? at : () => new Date(at.getTime());
  return store.run(f, fn);
}

/** A clock that starts at `start` and moves only when `advance(ms)` is called. */
export function manualClock(start: Date) {
  let t = start.getTime();
  return {
    now: () => new Date(t),
    advance(ms: number) {
      t += ms;
    },
    set(d: Date) {
      t = d.getTime();
    },
  };
}

const JAKARTA_OFFSET_MS = 7 * 3_600_000;

/** The UTC+7 midnight that starts the UTC+7 day containing `at` (the only value `votes.cast_at` may hold). */
export function jakartaMidnight(at: Date): Date {
  const local = at.getTime() + JAKARTA_OFFSET_MS;
  return new Date(local - (((local % 86_400_000) + 86_400_000) % 86_400_000) - JAKARTA_OFFSET_MS);
}
