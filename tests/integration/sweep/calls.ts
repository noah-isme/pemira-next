/**
 * The requests of the sweeps (route-sweep.test.ts, published-data.test.ts): seeded values for every dynamic segment.
 * The step that adds a route with a new segment, or a GET that does not answer JSON, adds it here.
 */
import { TARGET_SEED } from "../../contract/seed/target";
import type { RouteEntry } from "./registry";

const ACCOUNT_IDS = Object.values(TARGET_SEED.accounts).map((a) => a.id);

/** The seed has no check-ins; route-sweep.test.ts adds these: one waiting, one that ended in a vote. */
export const SWEPT_CHECKINS: Record<number, { election: number; station: number; voter: number; status: "PENDING" | "USED" }> = {
  1: { election: TARGET_SEED.openElectionId, station: 1, voter: 1, status: "PENDING" },
  2: { election: TARGET_SEED.endedUnsealedElectionId, station: 3, voter: 6, status: "USED" },
};

/** Seeded values per dynamic segment, for one election. */
export const PARAM_VALUES: Record<string, (electionId: number) => (string | number)[]> = {
  electionID: (e) => [e],
  electionId: (e) => [e],
  candidateID: (e) => TARGET_SEED.candidates[e] ?? [],
  tpsID: (e) => TARGET_SEED.tps[e] ?? [],
  voterID: (e) => TARGET_SEED.voters[e] ?? [],
  userID: () => ACCOUNT_IDS,
  checkinID: (e) => Object.keys(SWEPT_CHECKINS).filter((id) => SWEPT_CHECKINS[Number(id)].election === e),
  slot: () => ["primary", "secondary"],
  // The catch-all of unknown paths: a Go route that is not ported (docs/parity/not-ported.md).
  path: () => ["analytics"],
  // Nil UUID: the sweep only ever sees a 404 on GET /admin/candidates/{candidateID}/media/{mediaID}. The success
  // answer and the role checks are covered by step 25's own integration test.
  mediaID: () => ["00000000-0000-0000-0000-000000000000"],
};

/** Handlers whose GET legitimately answers something other than JSON, with the reason. */
export const NON_JSON: Record<string, string> = {
  "/api/v1/elections/{electionID}/candidates/{candidateID}/media/profile": "the candidate's profile photo (image bytes from the media bucket, step 20)",
  "/api/v1/admin/elections/{electionID}/voters/export": "the roll as XLSX (step 26); its cells are asserted in tests/integration/server/roll-export.test.ts",
  "/api/v1/admin/elections/{electionID}/voters/{voterID}/signature": "the voter's signature image (step 26)",
  "/api/v1/admin/elections/{electionID}/voters/import/template": "the CSV template of the roll import (step 28): a header row",
};

export type Call = { url: string; params: Record<string, string>; election: number };

export function callsFor(r: RouteEntry, elections: readonly number[]): Call[] {
  const out: Call[] = [];
  for (const election of elections) {
    let combos: Record<string, string>[] = [{}];
    for (const p of r.params) {
      const values = PARAM_VALUES[p];
      if (!values) throw new Error(`route sweep: no seeded values for {${p}} of ${r.template}; add them to PARAM_VALUES`);
      combos = combos.flatMap((c) => values(election).map((v) => ({ ...c, [p]: String(v) })));
    }
    for (const params of combos) {
      const path = r.template.replace(/\{(\w+)\}/g, (_m, n: string) => encodeURIComponent(params[n]));
      out.push({ url: `http://localhost${path}`, params, election });
      out.push({ url: `http://localhost${path}?election_id=${election}`, params, election });
    }
  }
  return out;
}
