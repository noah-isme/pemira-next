import { computeGroups, MIN_GROUP_VOTES, RESIDUAL, type Leaf } from "../../../src/server/results/groups";
import { table } from "./metrics";

/** Votes online and at each station, as the app's own rule publishes them. */
export type Split = { name: string; online: number; stations: Record<string, number> };

/** For each place: published by itself, or only as part of which group; and whether the two channels are published. */
export function published(s: Split): { rows: string[][]; channels: boolean; withheld: boolean } {
  const names = ["Online", ...Object.keys(s.stations)];
  const leaves: Leaf[] = [{ channel: "ONLINE", tpsId: null, votes: s.online }, ...Object.values(s.stations).map((votes, i): Leaf => ({ channel: "TPS", tpsId: i + 1, votes }))];
  const nameOf = (l: Leaf) => names[l.tpsId ?? 0];
  const groups = computeGroups(leaves);
  const total = leaves.reduce((n, l) => n + l.votes, 0);
  const withheld = total < MIN_GROUP_VOTES;
  const rows = groups.map((g) => {
    const together = groups.filter((x) => x.groupKey === g.groupKey);
    const votes = together.reduce((n, x) => n + x.votes, 0);
    const how = withheld ? "nothing is published" : g.groupKey !== RESIDUAL || together.length === 1 ? "by itself" : `only together: ${together.map(nameOf).join(" + ")} (${votes})`;
    return [nameOf(g), String(g.votes), how];
  });
  const mixed = [...Map.groupBy(groups, (g) => g.groupKey).values()].some((g) => new Set(g.map((l) => l.channel)).size > 1);
  return { rows, channels: !withheld && !mixed, withheld };
}

/** Under 200 voters: about 120 votes online and 80 at three stations, shared out in ways that differ in what is hidden. */
export const EXAMPLES: Split[] = [
  { name: "120 online, stations 40 / 30 / 10", online: 120, stations: { "TPS 1": 40, "TPS 2": 30, "TPS 3": 10 } },
  { name: "120 online, stations 50 / 27 / 3", online: 120, stations: { "TPS 1": 50, "TPS 2": 27, "TPS 3": 3 } },
  { name: "120 online, stations 76 / 2 / 2", online: 120, stations: { "TPS 1": 76, "TPS 2": 2, "TPS 3": 2 } },
  { name: "120 online, stations 80 / 0 / 0", online: 120, stations: { "TPS 1": 80, "TPS 2": 0, "TPS 3": 0 } },
  { name: "196 online, one station with 4", online: 196, stations: { "TPS 1": 4 } },
];

export function describeSplit(s: Split): string {
  const p = published(s);
  const channels = p.withheld ? "nothing" : p.channels ? "totals online and at stations: published" : "totals online and at stations: HIDDEN (a group mixes them)";
  return `${s.name}: ${channels}\n${table([["place", "votes", "votes per candidate are published"], ...p.rows])}`;
}
