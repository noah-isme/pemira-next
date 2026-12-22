import "server-only";
import { query } from "../db";

/**
 * `GET /voters/me/elections/{id}/status` (Go: electionvoter `GetStatus`). `voting_method` is the stated preference;
 * `is_blacklisted` is derived from eligibility (C14 removed the BLOCKED status; Go's read always says false).
 */
type Row = {
  election_voter_id: number;
  election_id: number;
  voter_id: number;
  nim: string;
  status: string;
  voting_method: string;
  tps_id: number | null;
  checked_in_at: Date | null;
  voted_at: Date | null;
  updated_at: Date;
  voter_type: string | null;
  name: string;
  email: string | null;
  faculty_code: string | null;
  study_program_code: string | null;
  cohort_year: number | null;
  is_blacklisted: boolean;
};

/** Go's `omitempty` fields: left out when null or empty. */
const OPTIONAL = new Set(["tps_id", "checked_in_at", "voted_at", "voter_type", "name", "email", "faculty_code", "study_program_code", "cohort_year"]);

export async function getVoterElectionStatus(electionId: number, voterId: number): Promise<Record<string, unknown> | null> {
  const r = await query<Row>(
    `SELECT ev.id AS election_voter_id, ev.election_id, ev.voter_id, ev.nim, ev.status::text AS status,
            ev.voting_method::text AS voting_method, ev.tps_id, ev.checked_in_at, ev.voted_at, ev.updated_at,
            v.voter_type, v.name, v.email, v.faculty_code, v.study_program_code, v.cohort_year,
            COALESCE(NOT vs.is_eligible, false) AS is_blacklisted
       FROM election_voters ev
       JOIN voters v ON v.id = ev.voter_id
       LEFT JOIN voter_status vs ON vs.election_id = ev.election_id AND vs.voter_id = ev.voter_id
      WHERE ev.election_id = $1 AND ev.voter_id = $2`,
    [electionId, voterId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return Object.fromEntries(Object.entries(row).filter(([k, v]) => !OPTIONAL.has(k) || (v !== null && v !== "")));
}
