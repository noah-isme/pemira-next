import "server-only";
import { now } from "../clock";
import { query } from "../db";

/**
 * App settings (port of pemira-api/internal/settings). A missing or non-numeric value reads as election 1, as Go.
 * Go's write is a bare UPDATE, which silently does nothing on a database without the row; here it is an upsert.
 */
async function electionSetting(key: "active_election_id" | "default_election_id"): Promise<number> {
  const value = (await query<{ value: string }>("SELECT value FROM app_settings WHERE key = $1", [key])).rows[0]?.value;
  const n = value !== undefined && /^[+-]?\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) ? n : 1;
}

export const getActiveElectionId = () => electionSetting("active_election_id");

export async function getSettings() {
  return { active_election_id: await getActiveElectionId(), default_election_id: await electionSetting("default_election_id") };
}

export async function setActiveElectionId(electionId: number, accountId: number): Promise<void> {
  await query(
    `INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('active_election_id', $1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $1, updated_at = $2, updated_by = $3`,
    [String(electionId), now(), accountId],
  );
}
