/**
 * Stops a real operation in the middle of its transaction, for the locking suites (plan step 31): the operation runs
 * as the application runs it, its own `withTx` and retry included, and waits at the barrier once it has sent its
 * k-th statement. Trying every k is what finds a deadlock: an operation that is only ever stopped with all its locks
 * held can never close a circle.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { Tx } from "@/server/db";
import { gate, type Operation, type Outcome } from "./concurrency";

const point = new AsyncLocalStorage<{ left: number; pause: () => Promise<void> }>();
type PlannedStop = { after: RegExp; used: boolean; reach: () => void; released: Promise<void> };
const stops = new AsyncLocalStorage<PlannedStop[]>();
const send = Tx.prototype.query;
Tx.prototype.query = async function (this: Tx, ...args: Parameters<typeof send>) {
  const r = await send.apply(this, args);
  const p = point.getStore();
  if (p && --p.left === 0) await p.pause();
  const stop = stops.getStore()?.find((s) => !s.used && s.after.test(String(args[0])));
  if (stop) {
    stop.used = true;
    stop.reach();
    await stop.released;
  }
  return r;
} as typeof send;

/** `reached` tells whether the operation had a k-th statement. */
export function pausedAfter(k: number, run: () => Promise<unknown>): { operation: Operation; reached: () => boolean } {
  let hit = false;
  return {
    operation: (atBarrier) =>
      point.run(
        {
          left: k,
          pause: () => {
            hit = true;
            return atBarrier();
          },
        },
        run,
      ),
    reached: () => hit,
  };
}

/**
 * Starts `run`, which waits after the first statement matching each of `after`, once per pattern (a retry runs through),
 * until that stop's `go`. For a race that needs one operation to stop twice, or two to stop at chosen statements.
 */
export function runWithStops(after: RegExp[], run: () => Promise<unknown>): { outcome: Promise<Outcome>; stops: { reached: Promise<void>; go: () => void }[] } {
  const planned = after.map((pattern) => {
    const [reached, released] = [gate(), gate()];
    return { plan: { after: pattern, used: false, reach: reached.open, released: released.opened }, reached: reached.opened, go: released.open };
  });
  const outcome = stops.run(planned.map((s) => s.plan), run).then(
    (value): Outcome => ({ status: "fulfilled", value }),
    (reason: unknown): Outcome => ({ status: "rejected", reason }),
  );
  // An operation that ends before a stop would otherwise leave the test waiting for it.
  const ended = outcome.then((o) => {
    throw new Error(`ended before the stop: ${o.status === "rejected" ? String(o.reason) : "succeeded"}`);
  });
  ended.catch(() => {});
  return { outcome, stops: planned.map((s) => ({ reached: Promise.race([s.reached, ended]), go: s.go })) };
}
