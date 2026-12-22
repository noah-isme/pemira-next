/**
 * Detector for per-candidate vote numbers in an API response (plan "Vote secrecy": per-candidate numbers are
 * returned only for a sealed election, through the publication function). Used by the route-registry sweep
 * (tests/integration/sweep/) on every GET handler; validated against the Go goldens, which do leak them
 * (tests/contract/per-candidate.test.ts).
 *
 * A finding is any of:
 * - a candidate object (one with a candidate id key; or a ballot `number` with a profile field such as
 *   `vision` or `photo_url`; or a `number` and a `name` inside a list or map named like candidates/results)
 *   holding a vote-count key with a number, directly or one level down (Go's `stats.total_votes`,
 *   `stats.percentage`);
 * - a map keyed by candidate ids or numbers whose values are numbers, under a key that names candidates or
 *   votes (Go's `candidate_votes: {"4": 2}`);
 * - a row naming a candidate (`candidate_id`, `candidate_number`, `candidate_name`) next to a count key.
 * Zero counts are findings too: the shape itself is what must not exist before sealing.
 */
export type Finding = { path: string; reason: string };

const COUNT_KEY = /^(votes?|vote_?count|votecount|total_?votes|totalvotes|count|tally|percentage|percent|pct|share|vote_?share|votes_?pct)$/i;
const CANDIDATE_ID_KEY = /^(candidate_?id|candidateid|candidate_?number|candidate_?name|candidate_?no)$/i;
const CANDIDATE_CONTAINER = /(candidate|kandidat|result|hasil|tally|tallies|ranking|per_?candidate|by_?candidate)/i;
const VOTE_MAP_KEY = /(candidate|kandidat|vote|suara|result|hasil|tally)/i;

const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function countsIn(o: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (COUNT_KEY.test(k) && isNum(v)) hits.push(k);
    else if (isObj(v) && /^(stats|statistics|result|results|summary|tally|votes)$/i.test(k)) {
      for (const [k2, v2] of Object.entries(v)) if (COUNT_KEY.test(k2) && isNum(v2)) hits.push(`${k}.${k2}`);
    }
  }
  return hits;
}

/** Fields only a candidate profile has (pemira-api/internal/candidate). */
const PROFILE_KEYS = ["vision", "missions", "photo_url", "short_bio", "long_bio", "tagline", "main_programs", "social_links", "photo_media_id"];

function looksLikeCandidate(o: Record<string, unknown>, container: string | undefined): boolean {
  const keys = Object.keys(o);
  if (keys.some((k) => CANDIDATE_ID_KEY.test(k))) return true;
  if ("number" in o && PROFILE_KEYS.some((k) => k in o)) return true;
  const inCandidateContainer = !!container && CANDIDATE_CONTAINER.test(container);
  return inCandidateContainer && "number" in o && ("name" in o || "id" in o);
}

export function findPerCandidateCounts(body: unknown): Finding[] {
  const out: Finding[] = [];
  const walk = (v: unknown, path: string, container: string | undefined) => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`, container));
      return;
    }
    if (!isObj(v)) return;
    if (looksLikeCandidate(v, container)) {
      const hits = countsIn(v);
      if (hits.length) out.push({ path, reason: `candidate object with ${hits.join(", ")}` });
    }
    for (const [k, x] of Object.entries(v)) {
      if (isObj(x) && VOTE_MAP_KEY.test(k)) {
        const entries = Object.entries(x);
        if (entries.length > 0 && entries.every(([mk, mv]) => /^\d+$/.test(mk) && isNum(mv))) {
          out.push({ path: `${path}.${k}`, reason: "map of candidate ids to numbers" });
        }
      }
      walk(x, `${path}.${k}`, Array.isArray(x) || isObj(x) ? k : container);
    }
  };
  walk(body, "$", undefined);
  return out;
}
