import "server-only";
import { now } from "../clock";
import { query } from "../db";
import { applyLazyStatus, ElectionNotFoundError, getElectionRow } from "./public";
import { effectiveStatus } from "../tps/checkin";

/**
 * The signed-in voter's view of one election (port of pemira-api/internal/election/service.go `GetMeStatus`,
 * `GetMeHistory`). Go's `online_allowed`/`tps_allowed`/`preferred_method` columns are gone (C14): a channel is
 * allowed when the election enables it and the voter is eligible; the preference is `election_voters.voting_method`
 * and only colours `method` until a vote exists.
 */
export type MeStatus = {
  election_id: number;
  voter_id: number;
  eligible: boolean;
  has_voted: boolean;
  method: "NONE" | "ONLINE" | "TPS";
  preferred_method?: "ONLINE" | "TPS";
  tps_id?: number;
  last_vote_at?: Date;
  online_allowed: boolean;
  tps_allowed: boolean;
};

export async function getMeStatus(voterId: number, electionId: number): Promise<MeStatus> {
  const election = await getElectionRow(electionId);
  if (!election) throw new ElectionNotFoundError();
  await applyLazyStatus(election);

  const row = (
    await query<{
      is_eligible: boolean;
      has_voted: boolean;
      voting_method: "ONLINE" | "TPS" | null;
      tps_id: number | null;
      voted_at: Date | null;
      preferred: "ONLINE" | "TPS" | null;
    }>(
      `SELECT vs.is_eligible, vs.has_voted, vs.voting_method::text AS voting_method, vs.tps_id, vs.voted_at,
              ev.voting_method::text AS preferred
         FROM voter_status vs
         JOIN election_voters ev ON ev.election_id = vs.election_id AND ev.voter_id = vs.voter_id
        WHERE vs.election_id = $1 AND vs.voter_id = $2`,
      [electionId, voterId],
    )
  ).rows[0];
  if (!row) {
    return { election_id: electionId, voter_id: voterId, eligible: false, has_voted: false, method: "NONE", online_allowed: false, tps_allowed: false };
  }
  return {
    election_id: electionId,
    voter_id: voterId,
    eligible: row.is_eligible,
    has_voted: row.has_voted,
    method: row.voting_method ?? row.preferred ?? "NONE",
    ...(row.preferred ? { preferred_method: row.preferred } : {}),
    ...(row.tps_id !== null ? { tps_id: row.tps_id } : {}),
    ...(row.voted_at ? { last_vote_at: row.voted_at } : {}),
    online_allowed: election.online_enabled && row.is_eligible,
    tps_allowed: election.tps_enabled && row.is_eligible,
  };
}

export type HistoryItem = { type: string; timestamp: Date; details: string };
export type MeHistory = {
  voting: HistoryItem[];
  checkins: HistoryItem[];
  registration: HistoryItem[];
  qr: HistoryItem[];
  activities: HistoryItem[];
};

/** Everything here is the voter's own, from voter-side tables only; no ballot is read. */
export async function getMeHistory(voterId: number, accountId: number, electionId: number): Promise<MeHistory> {
  if (!(await getElectionRow(electionId))) throw new ElectionNotFoundError();
  const h: MeHistory = { voting: [], checkins: [], registration: [], qr: [], activities: [] };

  const status = (
    await query<{ created_at: Date; voted_at: Date | null; voting_method: string | null }>(
      "SELECT created_at, voted_at, voting_method::text AS voting_method FROM voter_status WHERE election_id = $1 AND voter_id = $2",
      [electionId, voterId],
    )
  ).rows[0];
  // As Go: a voter who is not on the roll of this election gets an empty history.
  if (!status) return h;
  h.registration.push({ type: "REGISTRATION", timestamp: status.created_at, details: "Terdaftar sebagai pemilih" });
  if (status.voted_at) {
    h.voting.push({ type: "VOTING", timestamp: status.voted_at, details: status.voting_method ? `Voting via ${status.voting_method}` : "Voting" });
  }

  const checkins = await query<{ status: string; scan_at: Date; used_at: Date | null; tps_id: number }>(
    `SELECT ${effectiveStatus("c", "e", "$3")} AS status, c.scan_at, c.used_at, c.tps_id FROM tps_checkins c JOIN elections e ON e.id = c.election_id
      WHERE c.election_id = $1 AND c.voter_id = $2 ORDER BY c.scan_at DESC LIMIT 20`,
    [electionId, voterId, now()],
  );
  for (const c of checkins.rows) {
    h.checkins.push({ type: "CHECKIN", timestamp: c.scan_at, details: `Status ${c.status} (TPS ${c.tps_id})` });
    if (c.used_at) h.voting.push({ type: "VOTING", timestamp: c.used_at, details: `Voting via TPS ${c.tps_id}` });
  }

  const qr = await query<{ created_at: Date; rotated_at: Date | null }>(
    "SELECT created_at, rotated_at FROM voter_tps_qr WHERE voter_id = $1 AND election_id = $2 ORDER BY created_at DESC LIMIT 10",
    [voterId, electionId],
  );
  for (const q of qr.rows) {
    h.qr.push({ type: "QR", timestamp: q.rotated_at ?? q.created_at, details: q.rotated_at ? "QR rotated" : "QR generated" });
  }

  const sessions = await query<{ created_at: Date; revoked_at: Date | null }>(
    "SELECT created_at, revoked_at FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10",
    [accountId],
  );
  for (const s of sessions.rows) {
    h.activities.push({ type: "LOGIN", timestamp: s.created_at, details: "Login" });
    if (s.revoked_at) h.activities.push({ type: "LOGOUT", timestamp: s.revoked_at, details: "Logout" });
  }
  return h;
}
