import "server-only";
import { sqlState, type Tx } from "../db";
import { lockAccounts, lockVotersForEdit, lockVoterStatus } from "../locks";
import { facultyCodeOf, loadUnits, programCodeOf, type Units, type VoterType } from "./units";

export type { VoterType } from "./units";

/**
 * Enrolling voters (plan "Enrolling a voter, one routine"). The single-voter form (step 26) and the import
 * (step 28) both write a voter through `enrolVoters`: `voters`, the identity row (`students`, `lecturers` or
 * `staff_members`), `election_voters`, `voter_status`, and a `user_accounts` row without a password.
 *
 * Locks (lock table): the caller's transaction already holds the roll advisory lock and the election's
 * FOR KEY SHARE. This routine then writes level by level for all rows, so call it once per transaction with every
 * row; it sends them in chunks itself.
 */
export type VoterFields = {
  /** Undefined keeps what an existing voter has; null clears it. */
  name?: string;
  email?: string | null;
  phone?: string | null;
  facultyCode?: string | null;
  facultyName?: string | null;
  studyProgramCode?: string | null;
  studyProgramName?: string | null;
  cohortYear?: number | null;
  semester?: number | null;
  academicStatus?: string;
};
export type EnrolRow = VoterFields & {
  /** The identifier: NIM, NIDN or NIP. Trimmed and valid (`isIdentifier`); unique within one call. */
  nim: string;
  name: string;
  voterType: VoterType;
  /** Undefined: PENDING, ONLINE and no station for a new enrolment; what an existing one has when it is updated. */
  status?: "PENDING" | "VERIFIED" | "REJECTED";
  votingMethod?: "ONLINE" | "TPS";
  tpsId?: number | null;
};
export type EnrolOptions = {
  /**
   * `keep` (import): a voter already on the roll gets the given identity fields and nothing else; the voter type,
   * election state and account stay, and no `voter_status` or account row is locked, so no cast waits.
   * `update` (the form): the voter type, status, method and station of an enrolled voter are overwritten too.
   */
  existing: "keep" | "update";
};
export type Enrolled = {
  nim: string;
  voterId: number;
  enrolmentId: number;
  status: string;
  votingMethod: string;
  tpsId: number | null;
  createdVoter: boolean;
  createdEnrolment: boolean;
  createdAccount: boolean;
  /** The voter as it was, read under the row lock (null: new), and as this call wrote it. */
  before: VoterRow | null;
  after: VoterRow;
};

/** A new account cannot be created: its username (the identifier) or email belongs to another account. */
export class EnrolConflictError extends Error {
  readonly conflicts: { nim: string; field: "nim" | "email" }[];
  constructor(conflicts: { nim: string; field: "nim" | "email" }[]) {
    super(`${conflicts.length} voter(s) collide with another account`);
    this.name = "EnrolConflictError";
    this.conflicts = conflicts;
  }
}

/**
 * Another transaction has just created one of the new voters. Everything is undone and run once more (`withTx` with
 * `retry`), and then finds a known voter; hence the SQLSTATE of a serialization failure.
 */
export class VoterAppearedError extends Error {
  readonly code = "40001";
  constructor() {
    super("a new voter was created by another transaction at the same moment");
    this.name = "VoterAppearedError";
  }
}

/** `update` mode: a voter who has voted keeps their data; only type, status, method and station may change. */
export class EnrolVotedError extends Error {
  readonly nims: string[];
  constructor(nims: string[]) {
    super(`${nims.length} voter(s) have voted: their data cannot change`);
    this.name = "EnrolVotedError";
    this.nims = nims;
  }
}

/** Identifiers as the roll accepts them: letters, digits and `. _ / -`, starting with a letter or digit. */
export const isIdentifier = (v: string): boolean => /^[0-9A-Za-z][0-9A-Za-z._/-]{0,49}$/.test(v);

export type VoterRow = {
  id: number;
  nim: string;
  name: string;
  email: string | null;
  phone: string | null;
  faculty_code: string | null;
  faculty_name: string | null;
  study_program_code: string | null;
  study_program_name: string | null;
  cohort_year: number | null;
  semester: number | null;
  academic_status: string;
  voter_type: VoterType | null;
};
/** A voter to write: `id` is null for a new one. */
type Write = Omit<VoterRow, "id" | "voter_type"> & { id: number | null; voter_type: VoterType };

export const VOTER_COLUMNS = `id, nim, name, email, phone::text AS phone, faculty_code, faculty_name, study_program_code, study_program_name,
  cohort_year, semester, academic_status::text AS academic_status, voter_type`;

const CHUNK = 1000;
function* chunks<T>(rows: readonly T[]): Generator<T[]> {
  for (let i = 0; i < rows.length; i += CHUNK) yield rows.slice(i, i + CHUNK);
}
const byNim = (a: { nim: string }, b: { nim: string }) => (a.nim < b.nim ? -1 : a.nim > b.nim ? 1 : 0);

/** The voters, locked for an edit (ascending id), as stored. */
export async function lockAndReadVoters(tx: Tx, ids: readonly number[]): Promise<VoterRow[]> {
  await lockVotersForEdit(tx, ids);
  return (await tx.query<VoterRow>(`SELECT ${VOTER_COLUMNS} FROM voters WHERE id = ANY($1::bigint[]) ORDER BY id`, [ids])).rows;
}

/** `current` with the given fields, and the codes that belong to a changed faculty or programme name. */
export function mergeVoter(units: Units, current: VoterRow | null, nim: string, type: VoterType, f: VoterFields): Write {
  const pick = <T>(given: T | undefined, stored: T | undefined, fallback: T): T => (given !== undefined ? given : stored !== undefined ? stored : fallback);
  const facultyName = pick(f.facultyName, current?.faculty_name, null);
  const programName = pick(f.studyProgramName, current?.study_program_name, null);
  let facultyCode = pick(f.facultyCode, current?.faculty_code, null);
  if (f.facultyCode === undefined && facultyName !== (current?.faculty_name ?? null)) {
    facultyCode = facultyName === null ? null : facultyCodeOf(units, type, facultyName);
  }
  let programCode = pick(f.studyProgramCode, current?.study_program_code, null);
  if (f.studyProgramCode === undefined && programName !== (current?.study_program_name ?? null)) {
    programCode = programName === null ? null : programCodeOf(units, facultyCode, programName);
  }
  return {
    id: current?.id ?? null,
    nim,
    name: f.name ?? current?.name ?? nim,
    email: pick(f.email, current?.email, null),
    phone: pick(f.phone, current?.phone, null),
    faculty_code: facultyCode,
    faculty_name: facultyName,
    study_program_code: programCode,
    study_program_name: programName,
    cohort_year: pick(f.cohortYear, current?.cohort_year, null),
    semester: pick(f.semester, current?.semester, null),
    academic_status: f.academicStatus ?? current?.academic_status ?? "ACTIVE",
    voter_type: type,
  };
}

const RECORDSET = `jsonb_to_recordset($1::jsonb) AS r(id bigint, nim text, name text, email text, phone text, faculty_code text, faculty_name text,
  study_program_code text, study_program_name text, cohort_year int, semester int, academic_status text, voter_type text)`;

/**
 * Identity rows, upserted by identifier; an unchanged one is not rewritten. Details of an identity row stay where the
 * voter has none; clearing a voter's own value reaches it through the trigger.
 */
const IDENTITY_SQL: Record<VoterType, string> = {
  STUDENT: `INSERT INTO students AS i (nim, name, faculty_code, program_code, cohort_year)
    SELECT nim, name, faculty_code, study_program_code, cohort_year FROM ${RECORDSET} ORDER BY nim
    ON CONFLICT (nim) DO UPDATE SET name = EXCLUDED.name, faculty_code = coalesce(EXCLUDED.faculty_code, i.faculty_code),
      program_code = coalesce(EXCLUDED.program_code, i.program_code), cohort_year = coalesce(EXCLUDED.cohort_year, i.cohort_year), updated_at = now()
    WHERE (i.name, i.faculty_code, i.program_code, i.cohort_year) IS DISTINCT FROM
      (EXCLUDED.name, coalesce(EXCLUDED.faculty_code, i.faculty_code), coalesce(EXCLUDED.program_code, i.program_code), coalesce(EXCLUDED.cohort_year, i.cohort_year))`,
  LECTURER: `INSERT INTO lecturers AS i (nidn, name, email, faculty_code, faculty_name, department_code, department_name)
    SELECT nim, name, email, faculty_code, faculty_name, study_program_code, study_program_name FROM ${RECORDSET} ORDER BY nim
    ON CONFLICT (nidn) DO UPDATE SET name = EXCLUDED.name, email = coalesce(EXCLUDED.email, i.email),
      faculty_code = coalesce(EXCLUDED.faculty_code, i.faculty_code), faculty_name = coalesce(EXCLUDED.faculty_name, i.faculty_name),
      department_code = coalesce(EXCLUDED.department_code, i.department_code), department_name = coalesce(EXCLUDED.department_name, i.department_name),
      updated_at = now()
    WHERE (i.name, i.email, i.faculty_code, i.faculty_name, i.department_code, i.department_name) IS DISTINCT FROM
      (EXCLUDED.name, coalesce(EXCLUDED.email, i.email), coalesce(EXCLUDED.faculty_code, i.faculty_code), coalesce(EXCLUDED.faculty_name, i.faculty_name),
       coalesce(EXCLUDED.department_code, i.department_code), coalesce(EXCLUDED.department_name, i.department_name))`,
  STAFF: `INSERT INTO staff_members AS i (nip, name, email, unit_code, unit_name)
    SELECT nim, name, email, faculty_code, faculty_name FROM ${RECORDSET} ORDER BY nim
    ON CONFLICT (nip) DO UPDATE SET name = EXCLUDED.name, email = coalesce(EXCLUDED.email, i.email),
      unit_code = coalesce(EXCLUDED.unit_code, i.unit_code), unit_name = coalesce(EXCLUDED.unit_name, i.unit_name), updated_at = now()
    WHERE (i.name, i.email, i.unit_code, i.unit_name) IS DISTINCT FROM
      (EXCLUDED.name, coalesce(EXCLUDED.email, i.email), coalesce(EXCLUDED.unit_code, i.unit_code), coalesce(EXCLUDED.unit_name, i.unit_name))`,
};

/** The record with the ids of its identity row: exactly the one of its type. */
const LINKED = `(SELECT r.*, s.id AS student_id, s.class_label AS student_class_label, l.id AS lecturer_id, m.id AS staff_id,
          coalesce(s.faculty_code, l.faculty_code, m.unit_code) AS identity_faculty_code, coalesce(l.faculty_name, m.unit_name) AS identity_faculty_name,
          coalesce(s.program_code, l.department_code) AS identity_program_code, s.cohort_year AS identity_cohort_year
     FROM ${RECORDSET}
     LEFT JOIN students s ON r.voter_type = 'STUDENT' AND s.nim = r.nim
     LEFT JOIN lecturers l ON r.voter_type = 'LECTURER' AND l.nidn = r.nim
     LEFT JOIN staff_members m ON r.voter_type = 'STAFF' AND m.nip = r.nim) x`;

const FIELDS = ["name", "email", "phone", "faculty_code", "faculty_name", "study_program_code", "study_program_name", "cohort_year", "semester", "voter_type", "student_id", "lecturer_id", "staff_id"];
const FROM_X = [...FIELDS.map((c) => `x.${c}`), "x.academic_status::academic_status"].join(", ");
const COLUMNS = [...FIELDS, "academic_status"];

/**
 * The columns the identity triggers watch (`AFTER UPDATE OF`, 0001_init.sql). Naming one in a SET list fires the
 * trigger even when the value stays, and it then overwrites the identity row with whatever the voter lacks. So they
 * are written by a statement of their own, for the voters where one of them really changes, after the links are set.
 */
const WATCHED = ["faculty_code", "faculty_name", "study_program_code", "cohort_year"];

const UPDATE_PLAIN = (() => {
  const columns = COLUMNS.filter((c) => !WATCHED.includes(c));
  const from = columns.map((c) => (c === "academic_status" ? "x.academic_status::academic_status" : `x.${c}`)).join(", ");
  return `UPDATE voters v SET (${columns.join(", ")}) = ROW(${from}), updated_at = now() FROM ${LINKED}
    WHERE v.id = x.id AND (${columns.map((c) => `v.${c}`).join(", ")}) IS DISTINCT FROM (${from})`;
})();
/**
 * The triggers copy all their columns when one changes. What only the identity row knows (the voter has nothing and is
 * given nothing) is therefore taken over by the voter in the same statement, or a new cohort year would erase a
 * lecturer's faculty. A faculty and its name go together, so an old code never stands next to a new name.
 */
const UPDATE_WATCHED = (() => {
  const blank = (...columns: string[]) => columns.flatMap((c) => [`x.${c} IS NULL`, `v.${c} IS NULL`]).join(" AND ");
  const faculty = blank("faculty_code", "faculty_name");
  const program = blank("study_program_code", "study_program_name");
  return `UPDATE voters v SET
      faculty_code = CASE WHEN ${faculty} THEN x.identity_faculty_code ELSE x.faculty_code END,
      faculty_name = CASE WHEN ${faculty} THEN x.identity_faculty_name ELSE x.faculty_name END,
      study_program_code = CASE WHEN ${program} THEN x.identity_program_code ELSE x.study_program_code END,
      study_program_name = x.study_program_name,
      cohort_year = CASE WHEN ${blank("cohort_year")} THEN x.identity_cohort_year ELSE x.cohort_year END,
      class_label = coalesce(v.class_label, x.student_class_label), updated_at = now()
     FROM ${LINKED}
    WHERE v.id = x.id AND (${WATCHED.map((c) => `v.${c}`).join(", ")}) IS DISTINCT FROM (${WATCHED.map((c) => `x.${c}`).join(", ")})`;
})();

/**
 * Writes the identity rows, then the voters. Existing voters (`id` set) must be locked. A row that would not change
 * is left alone. Returns the voter id per identifier, and which voters are new.
 */
export async function writeVoters(tx: Tx, voters: readonly Write[]): Promise<Map<string, { id: number; created: boolean }>> {
  const out = new Map<string, { id: number; created: boolean }>();
  for (const chunk of chunks([...voters].sort(byNim))) {
    for (const type of ["STUDENT", "LECTURER", "STAFF"] as const) {
      const own = chunk.filter((v) => v.voter_type === type);
      if (own.length > 0) await tx.query(IDENTITY_SQL[type], [JSON.stringify(own)]);
    }
    const existing = chunk.filter((v) => v.id !== null);
    if (existing.length > 0) {
      await tx.query(UPDATE_PLAIN, [JSON.stringify(existing)]);
      await tx.query(UPDATE_WATCHED, [JSON.stringify(existing)]);
      for (const v of existing) out.set(v.nim, { id: v.id!, created: false });
    }
    const added = chunk.filter((v) => v.id === null);
    if (added.length > 0) {
      // Waits for another election that is adding the same person, and never overwrites what it has written.
      const r = await tx.query<{ id: number; nim: string }>(
        `INSERT INTO voters (nim, ${COLUMNS.join(", ")}) SELECT x.nim, ${FROM_X} FROM ${LINKED} ORDER BY x.nim
         ON CONFLICT (nim) DO NOTHING RETURNING id, nim`,
        [JSON.stringify(added)],
      );
      if (r.rows.length < added.length) throw new VoterAppearedError();
      for (const v of r.rows) out.set(v.nim, { id: v.id, created: true });
    }
  }
  return out;
}

/** Name, role and identity link of the voters' accounts, brought in line with `voters` where they differ. */
export async function syncAccounts(tx: Tx, voterIds: readonly number[]): Promise<void> {
  const stale = await tx.query<{ id: number }>(
    `SELECT a.id FROM user_accounts a JOIN voters v ON v.id = a.voter_id
      WHERE v.id = ANY($1::bigint[]) AND a.role IN ('STUDENT', 'LECTURER', 'STAFF')
        AND (a.full_name, a.role::text, a.lecturer_id, a.staff_id) IS DISTINCT FROM (v.name, v.voter_type, v.lecturer_id, v.staff_id)`,
    [voterIds],
  );
  if (stale.rows.length === 0) return;
  const ids = await lockAccounts(tx, stale.rows.map((r) => r.id));
  await tx.query(
    `UPDATE user_accounts a SET full_name = v.name, role = v.voter_type::user_role, lecturer_id = v.lecturer_id, staff_id = v.staff_id
       FROM voters v WHERE v.id = a.voter_id AND a.id = ANY($1::bigint[])`,
    [ids],
  );
}

/**
 * The email of a voter's account follows an edit of the voter's email. Throws `EnrolConflictError` when it belongs to
 * another account.
 */
export async function setAccountEmail(tx: Tx, voter: { id: number; nim: string }, email: string | null): Promise<void> {
  const found = await tx.query<{ id: number }>(
    "SELECT id FROM user_accounts WHERE voter_id = $1 AND role IN ('STUDENT', 'LECTURER', 'STAFF') AND email IS DISTINCT FROM $2",
    [voter.id, email],
  );
  if (found.rows.length === 0) return;
  const ids = await lockAccounts(tx, found.rows.map((r) => r.id));
  try {
    await tx.query("UPDATE user_accounts SET email = $2 WHERE id = ANY($1::bigint[])", [ids, email]);
  } catch (e) {
    if (sqlState(e) !== "23505") throw e;
    throw new EnrolConflictError([{ nim: voter.nim, field: "email" }]);
  }
}

/** Accounts for the voters that have none: username = identifier, no password, not activated. Returns those voters' ids. */
async function createAccounts(tx: Tx, voterIds: readonly number[]): Promise<Set<number>> {
  const missing = (
    await tx.query<{ id: number; nim: string; email: string | null }>(
      `SELECT v.id, v.nim, nullif(v.email, '') AS email FROM voters v
        WHERE v.id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM user_accounts a WHERE a.voter_id = v.id) ORDER BY v.id`,
      [voterIds],
    )
  ).rows;
  if (missing.length === 0) return new Set();
  tx.locks.enter("user_accounts");
  const ids = missing.map((v) => v.id);
  const taken = (
    await tx.query<{ nim: string; field: "nim" | "email" }>(
      `SELECT v.nim, 'nim' AS field FROM voters v JOIN user_accounts a ON a.username = v.nim WHERE v.id = ANY($1::bigint[])
       UNION ALL
       SELECT v.nim, 'email' FROM voters v JOIN user_accounts a ON lower(a.email) = lower(v.email) AND a.email IS NOT NULL
        WHERE v.id = ANY($1::bigint[]) ORDER BY 1, 2`,
      [ids],
    )
  ).rows;
  const seen = new Set<string>();
  for (const v of missing) {
    const email = v.email?.toLowerCase();
    if (email && seen.has(email)) taken.push({ nim: v.nim, field: "email" });
    if (email) seen.add(email);
  }
  if (taken.length > 0) throw new EnrolConflictError(taken);
  for (const chunk of chunks(ids)) {
    try {
      await tx.query(
        `INSERT INTO user_accounts (username, email, full_name, role, is_active, voter_id, lecturer_id, staff_id)
         SELECT nim, nullif(email, ''), name, voter_type::user_role, true, id, lecturer_id, staff_id
           FROM voters WHERE id = ANY($1::bigint[]) ORDER BY id`,
        [chunk],
      );
    } catch (e) {
      // Another account took the username or email since the check.
      if (sqlState(e) !== "23505") throw e;
      const field = (e as { constraint?: string }).constraint === "ux_user_accounts_email" ? "email" : "nim";
      throw new EnrolConflictError(chunk.length === 1 ? [{ nim: missing.find((v) => v.id === chunk[0])!.nim, field }] : []);
    }
  }
  return new Set(ids);
}

/** Whether anything but the voter type differs. */
function dataChanged(before: VoterRow | undefined, after: Write): boolean {
  if (!before) return true;
  return (Object.keys(before) as (keyof VoterRow)[]).some((k) => k !== "id" && k !== "voter_type" && (before[k] ?? "") !== (after[k] ?? ""));
}

export async function enrolVoters(tx: Tx, electionId: number, rows: readonly EnrolRow[], opts: EnrolOptions): Promise<Enrolled[]> {
  if (!tx.locks.taken.some((t) => t.level === "roll" && t.detail === `election ${electionId}`) || tx.locks.electionLock?.id !== electionId) {
    throw new Error("enrolVoters: the transaction must hold the roll lock and the election row (lockRoll, lockElectionKeyShare)");
  }
  if (rows.length === 0) return [];
  const nims = rows.map((r) => r.nim);
  if (new Set(nims).size !== nims.length) throw new RangeError("enrolVoters: an identifier is given twice");
  if (!nims.every(isIdentifier)) throw new RangeError("enrolVoters: invalid identifier");

  const units = await loadUnits(tx);
  const known = (await tx.query<{ id: number }>("SELECT id FROM voters WHERE nim = ANY($1::text[])", [nims])).rows.map((r) => r.id);
  const current = new Map((await lockAndReadVoters(tx, known)).map((v) => [v.nim, v]));
  const merged = rows.map((r) => {
    const c = current.get(r.nim) ?? null;
    const type = opts.existing === "keep" ? (c?.voter_type ?? r.voterType) : r.voterType;
    return mergeVoter(units, c, r.nim, type, r);
  });
  const written = await writeVoters(tx, merged);
  const voterIds = rows.map((r) => written.get(r.nim)!.id);

  type Enrolment = { id: number; voter_id: number; status: string; voting_method: string; tps_id: number | null };
  const RETURNING = "id, voter_id, status::text AS status, voting_method::text AS voting_method, tps_id";
  const enrolments = new Map<number, Enrolment>();
  const created = new Set<number>();
  const remember = (r: { rows: Enrolment[] }) => r.rows.forEach((e) => enrolments.set(e.voter_id, e));
  const state = (r: EnrolRow) => ({
    voter_id: written.get(r.nim)!.id,
    nim: r.nim,
    status: r.status ?? null,
    voting_method: r.votingMethod ?? null,
    tps_id: r.tpsId ?? null,
    keep_tps: r.tpsId === undefined,
  });
  const STATE = "jsonb_to_recordset($2::jsonb) AS r(voter_id bigint, nim text, status text, voting_method text, tps_id bigint, keep_tps boolean)";

  remember(await tx.query<Enrolment>(`SELECT ${RETURNING} FROM election_voters WHERE election_id = $1 AND voter_id = ANY($2::bigint[])`, [electionId, voterIds]));
  const onRoll = rows.filter((r) => enrolments.has(written.get(r.nim)!.id));
  const notOnRoll = rows.filter((r) => !enrolments.has(written.get(r.nim)!.id));
  if (opts.existing === "update" && onRoll.length > 0) {
    const voted = new Set((await lockVoterStatus(tx, electionId, onRoll.map((r) => written.get(r.nim)!.id))).filter((s) => s.has_voted).map((s) => s.voter_id));
    // Read under the lock, so a cast that has just finished counts; throwing undoes the voter written above.
    const changed = merged.filter((m) => voted.has(written.get(m.nim)!.id) && dataChanged(current.get(m.nim), m));
    if (changed.length > 0) throw new EnrolVotedError(changed.map((m) => m.nim));
    for (const chunk of chunks(onRoll)) {
      remember(
        await tx.query<Enrolment>(
          `UPDATE election_voters ev SET status = coalesce(r.status::election_voter_status, ev.status),
                  voting_method = coalesce(r.voting_method::voting_method, ev.voting_method),
                  tps_id = CASE WHEN r.keep_tps THEN ev.tps_id ELSE r.tps_id END
             FROM ${STATE} WHERE ev.election_id = $1 AND ev.voter_id = r.voter_id
           RETURNING ev.id, ev.voter_id, ev.status::text AS status, ev.voting_method::text AS voting_method, ev.tps_id`,
          [electionId, JSON.stringify(chunk.map(state))],
        ),
      );
    }
  }
  for (const chunk of chunks(notOnRoll)) {
    const r = await tx.query<Enrolment>(
      `INSERT INTO election_voters (election_id, voter_id, nim, status, voting_method, tps_id)
       SELECT $1, r.voter_id, r.nim, coalesce(r.status, 'PENDING')::election_voter_status, coalesce(r.voting_method, 'ONLINE')::voting_method, r.tps_id FROM ${STATE} ORDER BY r.voter_id
       RETURNING ${RETURNING}`,
      [electionId, JSON.stringify(chunk.map(state))],
    );
    remember(r);
    r.rows.forEach((e) => created.add(e.voter_id));
  }
  await tx.query(
    // An existing row is never offered for insertion: its conflict check would wait for a cast that has just updated it.
    `INSERT INTO voter_status (election_id, voter_id) SELECT $1, r.id FROM unnest($2::bigint[]) AS r(id)
      WHERE NOT EXISTS (SELECT 1 FROM voter_status vs WHERE vs.election_id = $1 AND vs.voter_id = r.id) ORDER BY r.id
     ON CONFLICT (election_id, voter_id) DO NOTHING`,
    [electionId, voterIds],
  );
  if (opts.existing === "update") await syncAccounts(tx, voterIds);
  const accounts = await createAccounts(tx, voterIds);

  return rows.map((r, i) => {
    const v = written.get(r.nim)!;
    const e = enrolments.get(v.id)!;
    return {
      nim: r.nim,
      voterId: v.id,
      enrolmentId: e.id,
      status: e.status,
      votingMethod: e.voting_method,
      tpsId: e.tps_id,
      createdVoter: v.created,
      createdEnrolment: created.has(v.id),
      createdAccount: accounts.has(v.id),
      before: current.get(r.nim) ?? null,
      after: { ...merged[i], id: v.id },
    };
  });
}

export async function enrolVoter(tx: Tx, electionId: number, row: EnrolRow, opts: EnrolOptions): Promise<Enrolled> {
  return (await enrolVoters(tx, electionId, [row], opts))[0];
}
