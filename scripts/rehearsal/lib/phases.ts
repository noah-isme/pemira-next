/** The order of `rehearsal:run`; rehearsal:load goes between `hostile` and `rest`. */
export const ORDER = ["setup", "roll", "codes", "open", "accounts", "online", "stations", "hostile", "rest", "close", "results", "exports"] as const;
export type Phase = (typeof ORDER)[number];
export const PARTS: Record<string, readonly Phase[]> = { vote: ORDER.slice(0, ORDER.indexOf("rest")), close: ORDER.slice(ORDER.indexOf("rest")), all: ORDER };

/** Phases that would be skipped: every phase before a named one must be done, or named earlier. */
export function skipped(named: readonly Phase[], done: (p: Phase) => boolean): Phase[] {
  const missing = named.flatMap((p, i) => ORDER.slice(0, ORDER.indexOf(p)).filter((x) => !done(x) && !named.slice(0, i).includes(x)));
  return ORDER.filter((p) => missing.includes(p));
}

const DAY = 86_400_000;
/** Until `open` runs, voting is this far away: a pass may rest for some days between two commands. */
export const FAR_AHEAD_MS = 6 * DAY;
const VOTING_MS = 7 * DAY;

/** All six phases around the start of voting. Voting is long, since a results read seals one hour after its end. */
export function schedule(votingStart: number) {
  const window = (key: string, from: number, to: number) => ({ key, start_at: new Date(votingStart + from).toISOString(), end_at: new Date(votingStart + to).toISOString() });
  return [
    window("REGISTRATION", -9 * DAY, -7 * DAY), window("VERIFICATION", -7 * DAY, -5 * DAY), window("CAMPAIGN", -5 * DAY, -2 * DAY),
    window("QUIET_PERIOD", -2 * DAY, 0), window("VOTING", 0, VOTING_MS), window("RECAP", VOTING_MS, VOTING_MS + 2 * DAY),
  ];
}
