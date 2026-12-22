import "server-only";
import { query, type Tx } from "../db";
import type { UserRole } from "./token";

/**
 * The signed-in user as Go returns it (`AuthUser` and `UserProfile`, pemira-api/internal/auth/model.go, profile
 * per role from repository_pgx.go `GetUserProfile`). Absent ids and empty profile fields are left out.
 */
export type UserProfile = {
  name?: string;
  faculty_name?: string;
  study_program_name?: string;
  cohort_year?: number;
  class_label?: string;
  department_name?: string;
  position?: string;
  unit_name?: string;
  tps_code?: string;
  tps_name?: string;
};

export type AuthUser = {
  id: number;
  username: string;
  role: UserRole;
  voter_id?: number;
  tps_id?: number;
  lecturer_id?: number;
  staff_id?: number;
  profile: UserProfile;
};

type Row = {
  id: number;
  username: string;
  role: UserRole;
  voter_id: number | null;
  tps_id: number | null;
  lecturer_id: number | null;
  staff_id: number | null;
  v_name: string | null;
  v_faculty: string | null;
  v_program: string | null;
  v_cohort: number | null;
  v_class: string | null;
  l_name: string | null;
  l_faculty: string | null;
  l_department: string | null;
  l_position: string | null;
  s_name: string | null;
  s_unit: string | null;
  s_position: string | null;
  t_code: string | null;
  t_name: string | null;
};

const SQL = `SELECT a.id, a.username, a.role::text AS role, a.voter_id, a.tps_id, a.lecturer_id, a.staff_id,
       v.name AS v_name, v.faculty_name AS v_faculty, v.study_program_name AS v_program, v.cohort_year AS v_cohort, v.class_label AS v_class,
       l.name AS l_name, l.faculty_name AS l_faculty, l.department_name AS l_department, l."position" AS l_position,
       s.name AS s_name, s.unit_name AS s_unit, s."position" AS s_position,
       t.code AS t_code, t.name AS t_name
  FROM public.user_accounts a
  LEFT JOIN public.voters v ON v.id = a.voter_id
  LEFT JOIN public.lecturers l ON l.id = a.lecturer_id
  LEFT JOIN public.staff_members s ON s.id = a.staff_id
  LEFT JOIN public.tps t ON t.id = a.tps_id
 WHERE a.id = $1`;

/**
 * Go scans these columns into plain strings: one NULL among them fails the scan and the whole profile is
 * answered empty (golden `auth.me.lecturer`: no department, so not even the name). Kept for parity.
 */
function strings<K extends keyof UserProfile>(fields: Record<K, string | null>): Record<K, string> | null {
  return Object.values(fields).includes(null) ? null : (fields as Record<K, string>);
}

function profileOf(r: Row): UserProfile {
  let p: UserProfile | null = null;
  if (r.role === "STUDENT") {
    p = strings({ name: r.v_name, faculty_name: r.v_faculty, study_program_name: r.v_program, class_label: r.v_class });
    if (p && r.v_cohort !== null) p = { ...p, cohort_year: r.v_cohort };
  } else if (r.role === "LECTURER") {
    p = strings({ name: r.l_name, faculty_name: r.l_faculty, department_name: r.l_department, position: r.l_position });
  } else if (r.role === "STAFF") {
    p = strings({ name: r.s_name, unit_name: r.s_unit, position: r.s_position });
  } else if (r.role === "TPS_OPERATOR") {
    p = strings({ tps_code: r.t_code, tps_name: r.t_name });
  }
  return Object.fromEntries(Object.entries(p ?? {}).filter(([, v]) => v !== "")) as UserProfile;
}

/** The account as the sign-in response shows it, or null. Pass the open transaction, or null outside one. */
export async function loadAuthUser(tx: Tx | null, accountId: number): Promise<AuthUser | null> {
  const { rows } = tx ? await tx.query<Row>(SQL, [accountId]) : await query<Row>(SQL, [accountId]);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    role: r.role,
    ...(r.voter_id !== null && { voter_id: r.voter_id }),
    ...(r.tps_id !== null && { tps_id: r.tps_id }),
    ...(r.lecturer_id !== null && { lecturer_id: r.lecturer_id }),
    ...(r.staff_id !== null && { staff_id: r.staff_id }),
    profile: profileOf(r),
  };
}
