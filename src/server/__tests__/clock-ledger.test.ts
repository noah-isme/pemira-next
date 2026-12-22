// @vitest-environment node
import { describe, expect, test } from "vitest";
import { jakartaMidnight, manualClock, now, withClock } from "../clock";
import { LockLedger, LockOrderError } from "../lock-ledger";
import { CAST_ADVISORY_LOCK_NAMESPACE, ROLL_ADVISORY_LOCK_NAMESPACE } from "../locks";

describe("injectable clock", () => {
  test("now() is the system clock outside withClock, the given instant inside, also across awaits", async () => {
    const at = new Date("2026-12-21T16:59:59.999Z");
    expect(Math.abs(now().getTime() - Date.now())).toBeLessThan(1000);
    await withClock(at, async () => {
      await new Promise((r) => setTimeout(r, 5));
      expect(now().toISOString()).toBe(at.toISOString());
    });
    const c = manualClock(at);
    withClock(c.now, () => {
      c.advance(1);
      expect(now().toISOString()).toBe("2026-12-21T17:00:00.000Z");
    });
  });
  test("concurrent clocks do not see each other", async () => {
    const a = withClock(new Date(1000), async () => {
      await new Promise((r) => setTimeout(r, 10));
      return now().getTime();
    });
    const b = withClock(new Date(2000), async () => now().getTime());
    expect(await Promise.all([a, b])).toEqual([1000, 2000]);
  });
  test("jakartaMidnight is the UTC+7 day start (17:00Z of the previous UTC day)", () => {
    expect(jakartaMidnight(new Date("2026-12-21T16:59:59.999Z")).toISOString()).toBe("2026-12-20T17:00:00.000Z");
    expect(jakartaMidnight(new Date("2026-12-21T17:00:00.000Z")).toISOString()).toBe("2026-12-21T17:00:00.000Z");
    expect(jakartaMidnight(new Date("2026-12-22T03:00:00Z")).toISOString()).toBe("2026-12-21T17:00:00.000Z");
  });
});

describe("lock ledger: the global order of the lock table", () => {
  test("the order roll < election < voters < voter_status < check-ins < accounts < sessions is accepted", () => {
    const l = new LockLedger();
    l.roll(1);
    l.election(1, "KEY SHARE");
    l.enter("voters");
    l.record("voters", [3, 9]);
    l.enter("voter_status");
    l.record("voter_status", [4]);
    l.enter("checkins");
    l.enter("user_accounts");
    l.enter("user_sessions");
    // `taken` lists the locks actually recorded (enter() alone only moves the order forward).
    expect(l.taken.map((t) => t.level)).toEqual(["roll", "election", "voters", "voter_status"]);
  });
  test("nothing holding the election row may take the roll advisory lock", () => {
    const l = new LockLedger();
    l.election(1, "UPDATE");
    expect(() => l.roll(1)).toThrow(LockOrderError);
    const k = new LockLedger();
    k.election(1, "KEY SHARE");
    expect(() => k.roll(1)).toThrow(/roll advisory lock .* after a election lock/);
  });
  test("the election lock is never upgraded; FOR UPDATE first covers a later KEY SHARE", () => {
    const l = new LockLedger();
    l.election(1, "KEY SHARE");
    expect(() => l.election(1, "UPDATE")).toThrow(/upgrade/);
    const u = new LockLedger();
    u.election(1, "UPDATE");
    expect(() => u.election(1, "KEY SHARE")).not.toThrow();
    expect(() => u.election(2, "KEY SHARE")).toThrow(/one election row only/);
  });
  test("a lower level after a higher one is refused (check-in before voter_status, account before check-in)", () => {
    const l = new LockLedger();
    l.enter("checkins");
    expect(() => l.enter("voter_status")).toThrow(LockOrderError);
    const a = new LockLedger();
    a.enter("user_accounts");
    expect(() => a.enter("checkins")).toThrow(LockOrderError);
    expect(() => a.election(1, "KEY SHARE")).toThrow(LockOrderError);
  });
  test("within a table, ids ascend across statements", () => {
    const l = new LockLedger();
    l.enter("voter_status");
    l.record("voter_status", [5, 8]);
    l.record("voter_status", [8, 9]);
    expect(() => l.record("voter_status", [6])).toThrow(/row 6 locked after row 9/);
    expect(() => l.record("voters", [2, 1])).toThrow(/row 1 locked after row 2/);
  });
  test("the cast lock comes before the election, once, for one voter", () => {
    const l = new LockLedger();
    l.cast(7);
    expect(() => l.cast(8)).toThrow(/one voter, once/);
    l.election(1, "KEY SHARE");
    const e = new LockLedger();
    e.election(1, "KEY SHARE");
    expect(() => e.cast(7)).toThrow(LockOrderError);
    expect(CAST_ADVISORY_LOCK_NAMESPACE).toBe(0x504d5202);
  });
  test("the roll advisory namespace is a fixed int4", () => {
    expect(Number.isInteger(ROLL_ADVISORY_LOCK_NAMESPACE)).toBe(true);
    expect(ROLL_ADVISORY_LOCK_NAMESPACE).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(ROLL_ADVISORY_LOCK_NAMESPACE).toBe(0x504d5201);
  });
});
