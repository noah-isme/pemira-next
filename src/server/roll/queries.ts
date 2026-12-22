import "server-only";
import { now } from "../clock";
import type { Actor } from "../adminuser";
import { writeAudit } from "../audit";
import { query, type Tx } from "../db";
import { notFound } from "../http/errors";
import { storage } from "../storage";

/**
 * Reads of the voter roll (port of pemira-api/internal/electionvoter and internal/dpt).
 *
 * `{voterID}` in every path is the enrolment, `election_voters.id`, as in Go. Reported status: BLOCKED for a voter who
 * may not vote (`is_eligible = false`), else the stored verification status; whether someone voted is `has_voted`.
 */
export type RollFilter = {
  search: string;
  voterType: string;
  status: string;
  votingMethod: string;
  facultyCode: string;
  studyProgramCode: string;
  cohortYear: number | null;
  tpsId: number | null;
  activation: ActivationStatus | "";
};
export const NO_FILTER: RollFilter = { search: "", voterType: "", status: "", votingMethod: "", facultyCode: "", studyProgramCode: "", cohortYear: null, tpsId: null, activation: "" };

const MAX_LIMIT = 100;

export const FROM = `FROM election_voters ev
  JOIN voters v ON v.id = ev.voter_id
  JOIN voter_status vs ON vs.election_id = ev.election_id AND vs.voter_id = ev.voter_id
  LEFT JOIN user_accounts ua ON ua.voter_id = v.id`;

const STATUS = "CASE WHEN NOT vs.is_eligible THEN 'BLOCKED' ELSE ev.status::text END";

export type Bind = (v: unknown) => string;

/** ACTIVE: has a password. CODE_ISSUED: has none, and a live activation code. NO_CODE: neither. */
export const ACTIVATION_STATUSES = ["ACTIVE", "CODE_ISSUED", "NO_CODE", "NO_ACCOUNT"] as const;
export type ActivationStatus = (typeof ACTIVATION_STATUSES)[number];

/** `at` is the bound parameter with the present time. Only a voter's own account counts, as in issuing. */
export const activationSql = (at: string) => `CASE
    WHEN ua.id IS NULL OR ua.role::text NOT IN ('STUDENT', 'LECTURER', 'STAFF') THEN 'NO_ACCOUNT'
    WHEN coalesce(ua.password_hash, '') <> '' THEN 'ACTIVE'
    WHEN EXISTS (SELECT 1 FROM account_tokens t WHERE t.account_id = ua.id AND ${liveActivation(at)}) THEN 'CODE_ISSUED'
    ELSE 'NO_CODE' END`;
/** A row `t` of `account_tokens` is an activation code that still works. */
export const liveActivation = (at: string) => `t.purpose = 'ACTIVATE' AND t.used_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > ${at}::timestamptz`;

/** ILIKE pattern that finds the text itself: `%` and `_` are not wildcards. */
const contains = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

export function rollWhere(electionId: number, f: RollFilter, bind: Bind): string {
  const where = [`ev.election_id = ${bind(electionId)}`];
  if (f.search) {
    const p = bind(contains(f.search));
    where.push(`(ev.nim ILIKE ${p} OR v.name ILIKE ${p})`);
  }
  if (f.voterType) where.push(`v.voter_type = ${bind(f.voterType)}`);
  if (f.status === "VOTED") where.push("vs.has_voted");
  else if (f.status === "BLOCKED") where.push("NOT vs.is_eligible");
  else if (f.status) where.push(`vs.is_eligible AND ev.status::text = ${bind(f.status)}`);
  if (f.votingMethod) where.push(`ev.voting_method::text = ${bind(f.votingMethod)}`);
  if (f.facultyCode) where.push(`v.faculty_code = ${bind(f.facultyCode)}`);
  if (f.studyProgramCode) where.push(`v.study_program_code = ${bind(f.studyProgramCode)}`);
  if (f.cohortYear !== null) where.push(`v.cohort_year = ${bind(f.cohortYear)}`);
  if (f.tpsId !== null) where.push(`ev.tps_id = ${bind(f.tpsId)}`);
  if (f.activation) where.push(`${activationSql(bind(now()))} = ${bind(f.activation)}`);
  return where.join(" AND ");
}

/** The UTC+7 year, for the semester derived from a student's cohort. */
export const jakartaYear = () => new Date(now().getTime() + 7 * 3_600_000).getUTCFullYear();

const semester = (year: string) => `coalesce(v.semester, CASE WHEN v.voter_type = 'STUDENT' THEN (${year}::int - v.cohort_year) * 2 + 1 END)`;

export type RollRow = {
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
  faculty_name: string | null;
  study_program_code: string | null;
  study_program_name: string | null;
  cohort_year: number | null;
  semester: number | null;
  academic_status: string | null;
  has_voted: boolean;
  last_login_at: Date | null;
  is_blacklisted: boolean;
  activation_status: ActivationStatus;
};

const rollColumns = (year: string, at: string) => `ev.id AS election_voter_id, ev.election_id, ev.voter_id, ev.nim, ${STATUS} AS status, ev.voting_method::text AS voting_method,
  ev.tps_id, ev.checked_in_at, ev.voted_at, ev.updated_at, v.voter_type, v.name, v.email, v.faculty_code, v.faculty_name, v.study_program_code,
  v.study_program_name, v.cohort_year, ${semester(year)} AS semester, v.academic_status::text AS academic_status, vs.has_voted, ua.last_login_at,
  NOT vs.is_eligible AS is_blacklisted, ${activationSql(at)} AS activation_status`;

/** Go's `omitempty` pointers: null fields are left out. */
export function withoutNulls<T extends object>(row: T): Partial<T> {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as Partial<T>;
}

export const binder = (): { params: unknown[]; bind: Bind } => {
  const params: unknown[] = [];
  return { params, bind: (v) => `$${params.push(v)}` };
};

const offset = (page: number, limit: number) => ((BigInt(page) - BigInt(1)) * BigInt(limit)).toString();

export async function listRoll(electionId: number, f: RollFilter, page: number, wanted: number) {
  const limit = Math.min(wanted, MAX_LIMIT);
  const count = binder();
  const total = (await query<{ n: number }>(`SELECT count(*) AS n ${FROM} WHERE ${rollWhere(electionId, f, count.bind)}`, count.params)).rows[0].n;
  const { params, bind } = binder();
  const where = rollWhere(electionId, f, bind);
  const { rows } = await query<RollRow>(
    `SELECT ${rollColumns(bind(jakartaYear()), bind(now()))} ${FROM} WHERE ${where} ORDER BY ev.updated_at DESC, ev.id DESC LIMIT ${bind(limit)} OFFSET ${bind(offset(page, limit))}`,
    params,
  );
  return { items: rows.length > 0 ? rows.map(withoutNulls) : null, page, limit, total_items: total, total_pages: Math.ceil(total / limit) };
}

/** Every row the filter matches, in the order of the list: the export. */
export async function readRoll(tx: Tx, electionId: number, f: RollFilter): Promise<(RollRow & { signed: boolean })[]> {
  const { params, bind } = binder();
  const where = rollWhere(electionId, f, bind);
  return (
    await tx.query<RollRow & { signed: boolean }>(
      `SELECT ${rollColumns(bind(jakartaYear()), bind(now()))}, vs.digital_signature_path IS NOT NULL AS signed ${FROM} WHERE ${where} ORDER BY ev.updated_at DESC, ev.id DESC`,
      params,
    )
  ).rows;
}

const BASIC = `ev.id AS election_voter_id, ev.election_id, ev.voter_id, ev.nim, ${STATUS} AS status, ev.voting_method::text AS voting_method, ev.tps_id,
  ev.checked_in_at, ev.voted_at, ev.updated_at, NOT vs.is_eligible AS is_blacklisted`;

/** The enrolment alone: the answer of PATCH and part of the lookup. */
export async function readEnrolment(tx: Tx | null, electionId: number, by: { enrolmentId: number } | { voterId: number }) {
  const sql = `SELECT ${BASIC} ${FROM} WHERE ev.election_id = $1 AND ${"enrolmentId" in by ? "ev.id" : "ev.voter_id"} = $2`;
  const params = [electionId, "enrolmentId" in by ? by.enrolmentId : by.voterId];
  const { rows } = tx ? await tx.query<RollRow>(sql, params) : await query<RollRow>(sql, params);
  return rows[0] ? withoutNulls(rows[0]) : null;
}

export async function lookupVoter(electionId: number, nim: string) {
  const row = (
    await query<{ id: number }>(
      `SELECT v.id, v.nim, v.name, v.voter_type, v.email, v.faculty_code, v.study_program_code, v.cohort_year,
              v.academic_status::text AS academic_status, (ua.id IS NOT NULL) AS has_account, v.lecturer_id, v.staff_id
         FROM voters v LEFT JOIN user_accounts ua ON ua.voter_id = v.id WHERE v.nim = $1`,
      [nim],
    )
  ).rows[0];
  if (!row) throw notFound("NOT_FOUND", "Pemilih dengan NIM tersebut tidak ditemukan");
  const enrolment = await readEnrolment(null, electionId, { voterId: row.id });
  return { voter: withoutNulls(row), ...(enrolment ? { election_voter: enrolment } : {}) };
}

type VoterRow = {
  voter_id: number;
  nim: string;
  name: string;
  faculty_name: string;
  study_program_name: string;
  semester: string;
  cohort_year: number | null;
  email: string;
  has_account: boolean;
  voter_type: string;
};
const VOTER = `v.id AS voter_id, v.nim, v.name, coalesce(v.faculty_name, '') AS faculty_name, coalesce(v.study_program_name, '') AS study_program_name,
  coalesce(v.semester::text, '') AS semester, v.cohort_year, coalesce(v.email, '') AS email, (ua.id IS NOT NULL) AS has_account,
  coalesce(ua.role::text, v.voter_type, '') AS voter_type`;

function toVoter({ semester: s, cohort_year, ...r }: VoterRow) {
  return {
    voter_id: r.voter_id,
    nim: r.nim,
    name: r.name,
    faculty_name: r.faculty_name,
    study_program_name: r.study_program_name,
    ...(s ? { semester: s, class_label: s } : {}),
    ...(cohort_year !== null ? { cohort_year } : {}),
    email: r.email,
    has_account: r.has_account,
    voter_type: r.voter_type,
  };
}

const voterNotFound = () => notFound("VOTER_NOT_FOUND", "Pemilih tidak ditemukan.");

/** The signature image of a voter. Read through the app: no answer names its object in the private bucket. Audited. */
export async function readSignature(electionId: number, enrolmentId: number, actor: Actor): Promise<ArrayBuffer> {
  const row = (await query<{ voter_id: number; path: string | null }>(`SELECT ev.voter_id, vs.digital_signature_path AS path ${FROM} WHERE ev.election_id = $1 AND ev.id = $2`, [electionId, enrolmentId])).rows[0];
  if (!row) throw voterNotFound();
  const file = row.path === null ? null : await storage().download("signatures", row.path);
  if (!file) throw notFound("SIGNATURE_NOT_FOUND", "Tanda tangan tidak ditemukan.");
  await writeAudit(null, {
    actorAccountId: actor.accountId,
    requestId: actor.requestId,
    action: "voter.signature_view",
    entityType: "voter",
    entityId: row.voter_id,
    metadata: { election_id: electionId },
  });
  return file.body;
}

export async function getVoter(electionId: number, enrolmentId: number) {
  type Row = VoterRow & { academic_status: string; roll_status: string; is_eligible: boolean; has_voted: boolean; voted_at: Date | null; method: string; vote_tps_id: number | null; signed: boolean };
  const row = (
    await query<Row>(
      `SELECT ${VOTER}, v.academic_status::text AS academic_status, ${STATUS} AS roll_status, vs.is_eligible, vs.has_voted, vs.voted_at, coalesce(vs.voting_method, ev.voting_method)::text AS method,
              vs.tps_id AS vote_tps_id, vs.digital_signature_path IS NOT NULL AS signed
         ${FROM} WHERE ev.election_id = $1 AND ev.id = $2`,
      [electionId, enrolmentId],
    )
  ).rows[0];
  if (!row) throw voterNotFound();
  return {
    ...toVoter(row),
    // Not in Go, both needed by the edit page: the status as the list shows it, and the academic status.
    academic_status: row.academic_status,
    election_voter_status: row.roll_status,
    status: {
      is_eligible: row.is_eligible,
      has_voted: row.has_voted,
      ...withoutNulls({ last_vote_at: row.voted_at, voting_method: row.method, last_vote_channel: row.method, last_tps_id: row.vote_tps_id, digital_signature_url: row.signed ? `/api/v1/admin/elections/${electionId}/voters/${enrolmentId}/signature` : null }),
    },
  };
}

/** Every voter of the database, whatever election. Go has no upper limit on `limit`; here it is 100. */
export async function listAllVoters(f: { faculty: string; studyProgram: string; search: string; cohortYear: number | null }, page: number, wanted: number) {
  const limit = Math.min(wanted, MAX_LIMIT);
  const { params, bind } = binder();
  const where = ["true"];
  if (f.faculty) where.push(`v.faculty_name = ${bind(f.faculty)}`);
  if (f.studyProgram) where.push(`v.study_program_name = ${bind(f.studyProgram)}`);
  if (f.cohortYear !== null) where.push(`v.cohort_year = ${bind(f.cohortYear)}`);
  if (f.search) {
    const p = bind(contains(f.search));
    where.push(`(v.nim ILIKE ${p} OR v.name ILIKE ${p})`);
  }
  const from = `FROM voters v LEFT JOIN user_accounts ua ON ua.voter_id = v.id WHERE ${where.join(" AND ")}`;
  const total = (await query<{ n: number }>(`SELECT count(*) AS n ${from}`, params)).rows[0].n;
  const { rows } = await query<VoterRow>(`SELECT ${VOTER} ${from} ORDER BY v.nim LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset(page, limit)]);
  return {
    // Go never fills the status here.
    items: rows.length > 0 ? rows.map((r) => ({ ...toVoter(r), status: { is_eligible: false, has_voted: false } })) : null,
    pagination: { page, limit, total_items: total, total_pages: Math.ceil(total / limit) },
  };
}
