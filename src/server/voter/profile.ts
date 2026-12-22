import "server-only";
import { now } from "../clock";
import { query } from "../db";

/**
 * Voter profile reads and writes (port of pemira-api/internal/voter/repository_pgx.go, "Profile-specific methods").
 * The stated voting method lives in `election_voters.voting_method` only (C14). It is a preference: nothing that
 * authorises a vote reads it.
 */
export type CompleteProfile = {
  personal_info: {
    voter_id: number;
    name: string;
    username: string;
    email: string | null;
    phone: string | null;
    faculty_name: string | null;
    study_program_name: string | null;
    cohort_year: number | null;
    semester: string;
    photo_url: string | null;
    voter_type: string;
  };
  voting_info: {
    preferred_method: string | null;
    has_voted: boolean;
    voted_at: Date | null;
    tps_name: string | null;
    tps_location: string | null;
  };
  participation: {
    total_elections: number;
    participated_elections: number;
    participation_rate: number;
    last_participation: Date | null;
  };
  account_info: { created_at: Date; last_login: Date | null; login_count: number; account_status: string };
};

/** Go's GetActiveElectionID: the running election with the latest voting start, else the newest. */
async function defaultElectionId(): Promise<number | null> {
  const r = await query<{ id: number }>(
    `SELECT id FROM elections
      ORDER BY (status IN ('REGISTRATION', 'CAMPAIGN', 'VOTING_OPEN')) DESC,
               CASE WHEN status IN ('REGISTRATION', 'CAMPAIGN', 'VOTING_OPEN') THEN voting_start_at END DESC,
               id DESC
      LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

type ProfileRow = CompleteProfile["personal_info"] &
  CompleteProfile["voting_info"] &
  CompleteProfile["account_info"] & { total_elections: number; participated: number; last_participation: Date | null };

export async function getCompleteProfile(voterId: number, accountId: number, electionId: number | null): Promise<CompleteProfile | null> {
  const election = electionId ?? (await defaultElectionId());
  const r = await query<ProfileRow>(
    `SELECT v.id AS voter_id, v.name, ua.username, v.email, v.phone::text AS phone, v.faculty_name,
            v.study_program_name, v.cohort_year,
            COALESCE(v.semester::text,
                     CASE WHEN v.cohort_year IS NOT NULL AND v.voter_type = 'STUDENT'
                          THEN (($4::int - v.cohort_year) * 2 + 1)::text ELSE '-' END) AS semester,
            v.photo_url, v.voter_type,
            ev.voting_method::text AS preferred_method, ev.voted_at IS NOT NULL AS has_voted, ev.voted_at,
            t.name AS tps_name, t.location AS tps_location,
            p.total_elections, p.participated, p.last_participation,
            ua.created_at, ua.last_login_at AS last_login, COALESCE(ua.login_count, 0) AS login_count,
            CASE WHEN ua.is_active THEN 'active' ELSE 'inactive' END AS account_status
       FROM voters v
       JOIN user_accounts ua ON ua.voter_id = v.id
       LEFT JOIN election_voters ev ON ev.voter_id = v.id AND ev.election_id = $3
       LEFT JOIN tps t ON t.id = ev.tps_id
      CROSS JOIN (SELECT count(*) AS total_elections, count(voted_at) AS participated, max(voted_at) AS last_participation
                    FROM election_voters WHERE voter_id = $1) p
      WHERE v.id = $1 AND ua.id = $2`,
    [voterId, accountId, election, now().getUTCFullYear()],
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    personal_info: {
      voter_id: x.voter_id,
      name: x.name,
      username: x.username,
      email: x.email,
      phone: x.phone,
      faculty_name: x.faculty_name,
      study_program_name: x.study_program_name,
      cohort_year: x.cohort_year,
      semester: x.semester,
      photo_url: x.photo_url,
      voter_type: x.voter_type,
    },
    voting_info: {
      preferred_method: x.preferred_method,
      has_voted: x.has_voted,
      voted_at: x.voted_at,
      tps_name: x.tps_name,
      tps_location: x.tps_location,
    },
    participation: {
      total_elections: x.total_elections,
      participated_elections: x.participated,
      participation_rate: x.total_elections > 0 ? (x.participated / x.total_elections) * 100 : 0,
      last_participation: x.last_participation,
    },
    account_info: { created_at: x.created_at, last_login: x.last_login, login_count: x.login_count, account_status: x.account_status },
  };
}

export type ProfileEdit = {
  email: string | null;
  phone: string | null;
  photo_url: string | null;
  faculty_code: string | null;
  study_program_code: string | null;
  cohort_year: number | null;
  class_label: string | null;
};

const MAX_CLASS_LABEL = 50;

/**
 * The columns the identity fields of an edit resolve to. A value that is not in the master data for the voter's
 * type is left out (and not reported in `updated_fields`): the profile page offers position names as
 * "programmes" to lecturers, which must neither be stored nor fail the whole save.
 */
async function identityColumns(voterId: number, edit: ProfileEdit): Promise<{ field: string; columns: [string, unknown][] }[] | null> {
  const voter = (
    await query<{ voter_type: string | null; faculty_code: string | null }>("SELECT voter_type, faculty_code FROM voters WHERE id = $1", [voterId])
  ).rows[0];
  if (!voter) return null;
  const type = voter.voter_type ?? "STUDENT";
  const out: { field: string; columns: [string, unknown][] }[] = [];

  let facultyCode = voter.faculty_code;
  if (edit.faculty_code) {
    const units = type === "LECTURER" ? "lecturer_units" : type === "STAFF" ? "staff_units" : null;
    const unitSql = units ? ` UNION ALL SELECT code, name, 2 FROM ${units} WHERE code = $1 OR name = $1` : "";
    const hit = (
      await query<{ code: string; name: string }>(
        `SELECT code, name, 1 AS rank FROM faculties WHERE code = $1${unitSql} ORDER BY rank LIMIT 1`,
        [edit.faculty_code],
      )
    ).rows[0];
    if (hit) {
      facultyCode = hit.code;
      out.push({ field: "faculty_code", columns: [["faculty_code", hit.code], ["faculty_name", hit.name]] });
    }
  }
  if (edit.study_program_code && type !== "STAFF") {
    const hit = (
      await query<{ code: string; name: string }>(
        `SELECT sp.code, sp.name FROM study_programs sp JOIN faculties f ON f.id = sp.faculty_id
          WHERE sp.code = $1 AND f.code = $2`,
        [edit.study_program_code, facultyCode],
      )
    ).rows[0];
    if (hit) out.push({ field: "study_program_code", columns: [["study_program_code", hit.code], ["study_program_name", hit.name]] });
  }
  if (type === "STUDENT" && edit.cohort_year !== null && edit.cohort_year >= 1900 && edit.cohort_year <= 2100) {
    out.push({ field: "cohort_year", columns: [["cohort_year", edit.cohort_year]] });
  }
  const label = edit.class_label?.trim();
  if (label && label.length <= MAX_CLASS_LABEL) out.push({ field: "class_label", columns: [["class_label", label]] });
  return out;
}

/**
 * Write the fields that are set and return their names (Go's `updated_fields`), or `null` for a voter that does
 * not exist. Only those columns appear in the SET list: the identity triggers are `AFTER UPDATE OF` the identity
 * columns, so naming one that did not change would rewrite the `students`/`lecturers`/`staff_members` row.
 */
export async function updateProfile(voterId: number, edit: ProfileEdit): Promise<string[] | null> {
  const columns: [string, unknown][] = [];
  const fields: string[] = [];
  for (const [field, column, value] of [
    ["email", "email", edit.email],
    ["phone", "phone", edit.phone],
    ["photo", "photo_url", edit.photo_url],
  ] as const) {
    if (value === null) continue;
    fields.push(field);
    columns.push([column, value]);
  }
  if (edit.faculty_code || edit.study_program_code || edit.cohort_year !== null || edit.class_label) {
    const identity = await identityColumns(voterId, edit);
    if (!identity) return null;
    for (const i of identity) {
      fields.push(i.field);
      columns.push(...i.columns);
    }
  }
  // Column names come from the literals above, never from the request.
  const set = [...columns.map(([c], i) => `${c} = $${i + 2}`), "updated_at = now()"].join(", ");
  const r = await query(`UPDATE voters SET ${set} WHERE id = $1`, [voterId, ...columns.map(([, v]) => v)]);
  return r.rowCount ? fields : null;
}

export async function deletePhoto(voterId: number): Promise<boolean> {
  const r = await query("UPDATE voters SET photo_url = NULL, updated_at = now() WHERE id = $1", [voterId]);
  return !!r.rowCount;
}

export type VotingMethodOutcome = "ok" | "already_voted" | "checked_in" | "not_enrolled";

/** Store the stated preference: `election_voters.voting_method` of this voter and election, nothing else. */
export async function updateVotingMethod(voterId: number, electionId: number, method: "ONLINE" | "TPS"): Promise<VotingMethodOutcome> {
  const state = (
    await query<{ has_voted: boolean; checked_in: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM voter_status WHERE voter_id = $1 AND election_id = $2 AND has_voted) AS has_voted,
              EXISTS (SELECT 1 FROM tps_checkins WHERE voter_id = $1 AND election_id = $2
                        AND status IN ('PENDING', 'APPROVED') AND expires_at > $3) AS checked_in`,
      [voterId, electionId, now()],
    )
  ).rows[0];
  if (state.has_voted) return "already_voted";
  if (state.checked_in && method === "ONLINE") return "checked_in";
  const r = await query("UPDATE election_voters SET voting_method = $3::voting_method WHERE voter_id = $1 AND election_id = $2", [
    voterId,
    electionId,
    method,
  ]);
  return r.rowCount ? "ok" : "not_enrolled";
}

export type ParticipationStats = {
  summary: { total_elections: number; participated: number; not_participated: number; participation_rate: number };
  elections: { election_id: number; election_name: string; year: number; voted: boolean; voted_at: Date | null; method: string }[] | null;
};

export async function getParticipationStats(voterId: number): Promise<ParticipationStats> {
  const { rows } = await query<NonNullable<ParticipationStats["elections"]>[number]>(
    `SELECT e.id AS election_id, e.name AS election_name, e.year, COALESCE(vs.has_voted, false) AS voted,
            vs.voted_at, COALESCE(vs.voting_method::text, 'NONE') AS method
       FROM elections e
       LEFT JOIN voter_status vs ON vs.election_id = e.id AND vs.voter_id = $1
      WHERE e.status IN ('CLOSED', 'ARCHIVED', 'VOTING_OPEN')
      ORDER BY e.year DESC, e.id`,
    [voterId],
  );
  const total = rows.length;
  const participated = rows.filter((r) => r.voted).length;
  return {
    summary: {
      total_elections: total,
      participated,
      not_participated: total - participated,
      participation_rate: total > 0 ? (participated / total) * 100 : 0,
    },
    // Go serialises its empty slice as null.
    elections: total > 0 ? rows : null,
  };
}
