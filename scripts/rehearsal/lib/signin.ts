/**
 * How long an electorate needs to sign in when everybody starts at once, under the counters of
 * src/server/auth/throttle.ts: fixed windows, taken in the order pair, identifier, address, then the cap on hashes.
 * A refused attempt has used up the counters before it, so whoever is refused by a busy address or by the cap too often
 * is locked by the pair counter until its 15-minute window ends. People try again when Retry-After allows it.
 */
export type Limits = { ip: number; cap: number; pair: number; pairWindowMinutes: number; identifier: number };
export const CURRENT: Limits = { ip: 20, cap: 30, pair: 5, pairWindowMinutes: 15, identifier: 30 };

export type Opening = { voters: number; addresses: number; /** Activation (set-password) and then sign-in. */ activate: boolean; /** Minute of the 15-minute window at which voting opens. */ startMinute?: number };
export type Outcome = { minutes: number; hashes: number; refused: number; locked: number; perMinute: number[] } | null;

export function simulate(limits: Limits, o: Opening): Outcome {
  type Person = { address: number; steps: number; ready: number; tries: Map<string, number>; wasLocked: boolean };
  const people: Person[] = Array.from({ length: o.voters }, (_, i) => ({ address: i % o.addresses, steps: o.activate ? 2 : 1, ready: 0, tries: new Map(), wasLocked: false }));
  const start = o.startMinute ?? 0;
  let hashes = 0;
  let refused = 0;
  const perMinute: number[] = [];
  let waiting = people;
  for (let m = 0; waiting.length > 0; m++) {
    if (m > 24 * 60) return null;
    const perAddress = new Map<string, number>();
    let slots = limits.cap;
    let done = 0;
    const window = Math.floor((start + m) / limits.pairWindowMinutes);
    // The order changes every minute: nobody is always last.
    const turn = waiting.map((p, i) => ({ p, at: (i * 7919 + m * 104_729) % 1_000_003 })).sort((a, b) => a.at - b.at);
    for (const { p } of turn) {
      while (p.steps > 0 && p.ready <= m) {
        const action = p.steps === 2 ? "reset" : "signin"; // each action has counters of its own
        const pairKey = `${action} ${window}`;
        const tries = (p.tries.get(pairKey) ?? 0) + 1;
        p.tries.set(pairKey, tries);
        if (tries > limits.pair) {
          p.ready = (window + 1) * limits.pairWindowMinutes - start;
          p.wasLocked = true;
          refused++;
          break;
        }
        const day = (p.tries.get(action) ?? 0) + 1;
        p.tries.set(action, day);
        if (day > limits.identifier) return null;
        const addressKey = `${action} ${p.address}`;
        const here = (perAddress.get(addressKey) ?? 0) + 1;
        perAddress.set(addressKey, here);
        if (here > limits.ip || slots === 0) {
          p.ready = m + 1;
          refused++;
          break;
        }
        slots--;
        hashes++;
        p.steps--;
        if (p.steps === 0) done++;
      }
    }
    perMinute.push(done);
    waiting = waiting.filter((p) => p.steps > 0);
  }
  return { minutes: perMinute.length, hashes, refused, locked: people.filter((p) => p.wasLocked).length, perMinute };
}

/** The lowest per-address limit, with a cap 10 above it, that lets everybody in within the time from one address. */
export function neededFor(voters: number, minutes: number, activate: boolean): { limits: Limits; outcome: NonNullable<Outcome> } {
  for (let ip = 5; ; ip += 5) {
    const limits = { ...CURRENT, ip, cap: ip + 10 };
    const outcome = simulate(limits, { voters, addresses: 1, activate });
    if (outcome && outcome.minutes <= minutes) return { limits, outcome };
  }
}
