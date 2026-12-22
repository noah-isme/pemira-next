import "server-only";
import { now } from "../clock";
import { query } from "../db";
import { readResults } from "../results";

/**
 * Live monitoring (port of pemira-api/internal/monitoring). Turnout (DEV-O1): every number and time comes from the
 * voter-side tables (`election_voters`, `voter_status`, `tps_checkins`), never from `votes`. `candidate_votes` holds
 * the overall numbers of the publication function, and is empty until they are published; `results_state` says why.
 */
type TpsStatRow = {
  tps_id: number;
  tps_name: string;
  code: string;
  total_votes: number;
  total_checkins: number;
  approved_checkins: number;
  pending_checkins: number;
  last_activity_at: Date | null;
};

export async function liveCount(electionId: number) {
  const { state, publication } = await readResults(electionId);
  const at = now();
  const { total_eligible, total_voted } = (
    await query<{ total_eligible: number; total_voted: number }>(
      `SELECT count(*) AS total_eligible, count(*) FILTER (WHERE vs.has_voted) AS total_voted
         FROM election_voters ev
         LEFT JOIN voter_status vs ON vs.election_id = ev.election_id AND vs.voter_id = ev.voter_id
        WHERE ev.election_id = $1`,
      [electionId],
    )
  ).rows[0];
  // Pending and approved count the effective state: a row past its expiry is neither (docs/tps-flow.md 2.2).
  const { rows } = await query<TpsStatRow>(
    `SELECT t.id AS tps_id, t.name AS tps_name, t.code,
            coalesce(v.total_votes, 0) AS total_votes,
            coalesce(c.total_checkins, 0) AS total_checkins,
            coalesce(c.approved_checkins, 0) AS approved_checkins,
            coalesce(c.pending_checkins, 0) AS pending_checkins,
            greatest(v.last_vote_at, c.last_checkin_at) AS last_activity_at
       FROM tps t
       LEFT JOIN (
         SELECT tps_id, count(*) AS total_votes, max(voted_at) AS last_vote_at
           FROM voter_status WHERE election_id = $1 AND has_voted AND tps_id IS NOT NULL GROUP BY tps_id
       ) v ON v.tps_id = t.id
       LEFT JOIN (
         SELECT tps_id, count(*) AS total_checkins,
                count(*) FILTER (WHERE status = 'APPROVED' AND expires_at > $2) AS approved_checkins,
                count(*) FILTER (WHERE status = 'PENDING' AND expires_at > $2) AS pending_checkins,
                max(greatest(scan_at, approved_at, used_at)) AS last_checkin_at
           FROM tps_checkins WHERE election_id = $1 GROUP BY tps_id
       ) c ON c.tps_id = t.id
      WHERE t.election_id = $1
      ORDER BY t.id`,
    [electionId, at],
  );
  return {
    election_id: electionId,
    timestamp: at,
    total_votes: total_voted,
    participation: {
      election_id: electionId,
      total_eligible,
      total_voted,
      participation_pct: total_eligible > 0 ? (total_voted * 100) / total_eligible : 0,
    },
    candidate_votes: Object.fromEntries(publication.state === "PUBLISHED" ? publication.overall.map((c) => [c.candidate_id, c.votes]) : []) as Record<string, number>,
    results_state: state,
    tps_stats: rows.map(({ last_activity_at, ...r }) => ({ ...r, ...(last_activity_at !== null && { last_activity_at }) })),
  };
}
