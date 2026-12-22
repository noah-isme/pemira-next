import "server-only";
import { now } from "../clock";
import { query } from "../db";
import { ElectionNotFoundError } from "../election/public";
import { openingIsDue, votingIsOpen } from "../voting/window";
import { effectiveStatus, type CheckinSource, type CheckinState, type VoterCheckin } from "./checkin";

type Row = {
  id: number;
  status: string;
  voting_start_at: Date | null;
  voting_end_at: Date | null;
  admin_closed_at: Date | null;
  sealed_at: Date | null;
  tps_enabled: boolean;
  is_eligible: boolean | null;
  has_voted: boolean | null;
  voted_at: Date | null;
  voting_method: "ONLINE" | "TPS" | null;
  voted_tps_id: number | null;
  voted_tps_name: string | null;
  c_id: number | null;
  c_status: CheckinState;
  c_source: CheckinSource;
  c_tps_id: number;
  c_tps_code: string;
  c_tps_name: string;
  c_created_at: Date;
  c_expires_at: Date;
  c_approved_at: Date | null;
  c_ended_at: Date | null;
  c_rejection_reason: string | null;
};

/**
 * $1 voter, $2 now. The current election is chosen by the rule of `getCurrentElection`, inside the one statement a
 * poll may cost (docs/tps-flow.md 8.3), without its lazy status update; a test holds the two together.
 */
const STATUS_SQL = `
  WITH e AS (
    SELECT x.id, x.status, x.voting_start_at, x.voting_end_at, x.admin_closed_at, x.sealed_at, x.tps_enabled
      FROM elections x
      LEFT JOIN (SELECT substring(value FROM '^\\s*\\+?(\\d{1,15})')::bigint AS id FROM app_settings WHERE key = 'active_election_id') s ON true
     WHERE x.id = s.id OR x.status <> 'ARCHIVED'
     ORDER BY (x.id = s.id) IS TRUE DESC,
              CASE x.status WHEN 'REGISTRATION' THEN 1 WHEN 'CAMPAIGN' THEN 2 WHEN 'VOTING_OPEN' THEN 3 ELSE 4 END,
              CASE WHEN x.status NOT IN ('REGISTRATION', 'CAMPAIGN', 'VOTING_OPEN') THEN x.year END DESC, x.id DESC
     LIMIT 1
  )
  SELECT e.id, e.status::text AS status, e.voting_start_at, e.voting_end_at, e.admin_closed_at, e.sealed_at, e.tps_enabled,
         vs.is_eligible, vs.has_voted, vs.voted_at, vs.voting_method::text AS voting_method, vt.id AS voted_tps_id, vt.name AS voted_tps_name,
         c.id AS c_id, ${effectiveStatus("c", "e", "$2")} AS c_status, c.source AS c_source, t.id AS c_tps_id, t.code AS c_tps_code, t.name AS c_tps_name,
         c.created_at AS c_created_at, c.expires_at AS c_expires_at, c.approved_at AS c_approved_at, c.ended_at AS c_ended_at, c.rejection_reason AS c_rejection_reason
    FROM e
    LEFT JOIN voter_status vs ON vs.election_id = e.id AND vs.voter_id = $1
    LEFT JOIN tps vt ON vt.id = vs.tps_id
    LEFT JOIN tps_checkins c ON c.id = (SELECT max(id) FROM tps_checkins WHERE election_id = e.id AND voter_id = $1)
    LEFT JOIN tps t ON t.id = c.tps_id`;

/** `GET /voting/tps/status`: where this voter stands in the current election. One read, no lock, no write. */
export async function getVoterTpsStatus(voterId: number) {
  const at = now();
  const r = (await query<Row>(STATUS_SQL, [voterId, at])).rows[0];
  if (!r) throw new ElectionNotFoundError();
  const checkin: VoterCheckin | null =
    r.c_id === null
      ? null
      : {
          id: r.c_id,
          status: r.c_status,
          source: r.c_source,
          tps: { id: r.c_tps_id, code: r.c_tps_code, name: r.c_tps_name },
          created_at: r.c_created_at,
          expires_at: r.c_expires_at,
          approved_at: r.c_approved_at,
          ended_at: r.c_ended_at,
          rejection_reason: r.c_rejection_reason,
        };
  return {
    server_now: at,
    election: {
      id: r.id,
      status: r.status,
      voting_start_at: r.voting_start_at,
      voting_end_at: r.voting_end_at,
      // The next check-in opens an election whose start has come.
      voting_open: votingIsOpen(r, at) || openingIsDue(r, at),
      tps_enabled: r.tps_enabled,
    },
    voter: {
      eligible: r.is_eligible ?? false,
      has_voted: r.has_voted ?? false,
      voted_at: r.voted_at,
      voted_method: r.voting_method,
      voted_tps: r.voted_tps_id === null ? null : { id: r.voted_tps_id, name: r.voted_tps_name! },
    },
    checkin,
  };
}
