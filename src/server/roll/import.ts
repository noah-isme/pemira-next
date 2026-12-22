import "server-only";
import { createHash, randomUUID } from "node:crypto";
import type { Actor } from "../adminuser";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { isQueryTimeout, query, withTx, type Tx } from "../db";
import { enrolVoters, EnrolConflictError, mergeVoter, VOTER_COLUMNS, VoterAppearedError, type EnrolRow, type VoterRow, type VoterType } from "../enrol";
import { loadUnits } from "../enrol/units";
import { ApiError, badRequest, conflict, notFound, serviceUnavailable } from "../http/errors";
import { lockElectionKeyShare, lockRoll } from "../locks";
import { storage } from "../storage";
import { votingHasEnded, type VotingWindow } from "../voting/window";
import { MAX_BYTES, readRollFile, REASONS, type FileRow, type Reason, type RejectedRow, type RollFile } from "./import-file";

/**
 * Voter roll import (plan step 28, docs/import-format.md). The browser uploads a CSV to a random path of the private
 * bucket; the preview examines it in a read-only transaction; the commit takes the content hash of the preview,
 * examines the same bytes again under the roll lock and enrols the good rows in that one transaction.
 *
 * An enrolled voter gets new identity fields and nothing else; nobody is removed. No `voter_status` or account row is
 * locked, so an import and a cast never wait for each other.
 */
const electionNotFound = () => notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");

function assertNotEnded(e: VotingWindow | undefined | null): void {
  if (!e) throw electionNotFound();
  if (votingHasEnded(e, now())) throw conflict("VOTING_ENDED", "Impor ditolak: pemungutan suara pemilu ini sudah berakhir.");
}

const WINDOW = "SELECT status::text AS status, voting_start_at, voting_end_at, admin_closed_at, sealed_at FROM elections WHERE id = $1";

export async function createUpload(electionId: number) {
  assertNotEnded((await query<VotingWindow>(WINDOW, [electionId])).rows[0]);
  const path = `elections/${electionId}/${randomUUID()}.csv`;
  const { url } = await storage().createSignedUploadUrl("imports", path);
  return { path, upload_url: url, method: "PUT", content_type: "text/csv", max_bytes: MAX_BYTES };
}

/** The path must be one that `createUpload` made for this very election. */
export function assertUploadPath(electionId: number, path: string | null): string {
  const m = /^elections\/([1-9]\d*)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.csv$/.exec(path ?? "");
  if (!m || m[1] !== String(electionId)) throw badRequest("VALIDATION_ERROR", "path tidak valid untuk pemilu ini.", { field: "path" });
  return m[0];
}

export function assertContentHash(hash: string | null): string {
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) throw badRequest("VALIDATION_ERROR", "content_hash dari pratinjau wajib diisi.", { field: "content_hash" });
  return hash;
}

async function readUpload(path: string): Promise<{ bytes: Uint8Array; hash: string }> {
  const file = await storage().download("imports", path);
  if (!file) throw notFound("IMPORT_NOT_FOUND", "Berkas tidak ditemukan. Unggah lagi.");
  const bytes = new Uint8Array(file.body);
  return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

/** Never hides the outcome of the import: an upload that could not be deleted is left to the daily job (../cron.ts). */
async function discard(path: string): Promise<void> {
  try {
    await storage().remove("imports", [path]);
  } catch (e) {
    console.error(`[import] could not delete ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ------------------------------------------------------------------------------------------ examination

type Known = VoterRow & { enrolled: boolean; has_account: boolean };
type Changes = Record<string, [unknown, unknown]>;
type Accepted = { row: number; voter: EnrolRow; type: VoterType; known: boolean; enrolled: boolean; hasAccount: boolean; changes: Changes };
type Examined = {
  accepted: Accepted[];
  rejected: RejectedRow[];
  warnings: { unknown_faculties: string[]; unknown_study_programs: string[]; voter_type_kept: number[] };
};

const IDENTITY_FIELDS = ["name", "email", "phone", "faculty_code", "faculty_name", "study_program_code", "study_program_name", "cohort_year"] as const;

/** Old and new value of every identity field that differs; nothing for a new voter. */
function changesOf(before: VoterRow | null, after: Omit<VoterRow, "id">): Changes {
  if (!before) return {};
  return Object.fromEntries(IDENTITY_FIELDS.filter((f) => after[f] !== before[f]).map((f) => [f, [before[f], after[f]]]));
}

/** What an import of the file would do now. Reads only, takes no lock. */
async function examine(tx: Tx, electionId: number, file: RollFile): Promise<Examined> {
  const nims = file.rows.map((r) => r.nim);
  const known = new Map(
    (
      await tx.query<Known>(
        `SELECT ${VOTER_COLUMNS},
                EXISTS (SELECT 1 FROM election_voters ev WHERE ev.election_id = $2 AND ev.voter_id = voters.id) AS enrolled,
                EXISTS (SELECT 1 FROM user_accounts a WHERE a.voter_id = voters.id) AS has_account
           FROM voters WHERE nim = ANY($1::text[])`,
        [nims, electionId],
      )
    ).rows.map((v) => [v.nim, v]),
  );
  const reasons = new Map(file.rows.map((r) => [r.nim, new Set<Reason>(r.reasons)]));

  // Sign-in also accepts a username in another case, so an identifier that differs only by case is taken as well.
  const usernames = await tx.query<{ nim: string }>(
    `SELECT DISTINCT r.nim FROM unnest($1::text[]) AS r(nim) JOIN user_accounts a ON lower(a.username) = lower(r.nim)
       LEFT JOIN voters v ON v.id = a.voter_id WHERE v.nim IS DISTINCT FROM r.nim`,
    [nims],
  );
  for (const { nim } of usernames.rows) reasons.get(nim)!.add("NIM_TAKEN");

  // The address each voter ends up with; a new account of a known voter is created with the stored one.
  const emailOf = (r: FileRow): string | undefined => {
    const k = known.get(r.nim);
    return r.email ?? (k && !k.has_account ? k.email?.toLowerCase() || undefined : undefined);
  };
  const byEmail = new Map<string, string[]>();
  for (const r of file.rows) {
    const email = emailOf(r);
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), r.nim]);
  }
  for (const same of byEmail.values()) if (same.length > 1) for (const nim of same) reasons.get(nim)!.add("EMAIL_DUPLICATE");
  const pairs = [...byEmail].flatMap(([email, of]) => of.map((nim) => ({ email, nim })));
  const emails = await tx.query<{ nim: string }>(
    `SELECT DISTINCT r.nim FROM unnest($1::text[], $2::text[]) AS r(nim, email) JOIN user_accounts a ON lower(a.email) = r.email AND a.email IS NOT NULL
       LEFT JOIN voters v ON v.id = a.voter_id WHERE v.nim IS DISTINCT FROM r.nim`,
    [pairs.map((p) => p.nim), pairs.map((p) => p.email)],
  );
  for (const { nim } of emails.rows) reasons.get(nim)!.add("EMAIL_TAKEN");

  const units = await loadUnits(tx);
  const accepted: Accepted[] = [];
  const rejected = [...file.unreadable];
  const faculties = new Set<string>();
  const programs = new Set<string>();
  const typeKept: number[] = [];
  for (const r of file.rows) {
    const why = reasons.get(r.nim)!;
    if (why.size > 0) {
      rejected.push({ row: r.row, nim: r.nim, reasons: [...why] });
      continue;
    }
    const current = known.get(r.nim) ?? null;
    const type = current?.voter_type ?? r.voter.voterType;
    const merged = mergeVoter(units, current, r.nim, type, r.voter);
    accepted.push({
      row: r.row,
      voter: r.voter,
      type,
      known: current !== null,
      enrolled: current?.enrolled ?? false,
      hasAccount: current?.has_account ?? false,
      changes: changesOf(current, merged),
    });
    if (r.voter.facultyName && merged.faculty_code === null) faculties.add(r.voter.facultyName);
    if (r.voter.studyProgramName && merged.study_program_code === null) programs.add(r.voter.studyProgramName);
    if (r.typeGiven && type !== r.voter.voterType) typeKept.push(r.row);
  }
  return {
    accepted,
    rejected: rejected.sort((a, b) => a.row - b.row),
    warnings: { unknown_faculties: [...faculties].sort(), unknown_study_programs: [...programs].sort(), voter_type_kept: typeKept },
  };
}

const hasChanges = (a: Accepted) => Object.keys(a.changes).length > 0;
const isChanged = (a: Accepted) => a.enrolled && hasChanges(a);
/** New on this roll, but known from another election, whose data this file overwrites for both. */
const isOverwritten = (a: Accepted) => !a.enrolled && hasChanges(a);

function report(hash: string, file: RollFile, x: Examined) {
  const added = x.accepted.filter((a) => !a.enrolled).length;
  const updated = x.accepted.filter(isChanged).length;
  const used = new Set(x.rejected.flatMap((r) => r.reasons));
  return {
    content_hash: hash,
    summary: {
      total_rows: file.totalRows,
      new_voters: added,
      /** Among the new ones: voters known from another election, and those of them whose shared data changes. */
      known_voters: x.accepted.filter((a) => a.known && !a.enrolled).length,
      overwritten_voters: x.accepted.filter(isOverwritten).length,
      updated_voters: updated,
      unchanged_voters: x.accepted.length - added - updated,
      new_accounts: x.accepted.filter((a) => !a.hasAccount).length,
      superseded_rows: file.superseded.length,
      rejected_rows: x.rejected.length,
    },
    superseded_rows: file.superseded,
    rejected_rows: x.rejected,
    /** The text of every reason used above. */
    reasons: Object.fromEntries([...used].map((r) => [r, REASONS[r]])),
    warnings: { ignored_columns: file.ignoredColumns, multiline_rows: file.multiline, ...x.warnings },
  };
}
export type ImportReport = ReturnType<typeof report>;

// ------------------------------------------------------------------------------------------ preview and commit

/** How many new and changed voters a preview lists; the counts are always complete. */
export const PREVIEW_ROWS = 100;

export async function previewImport(electionId: number, path: string) {
  try {
    const { bytes, hash } = await readUpload(path);
    const file = readRollFile(bytes);
    const x = await withTx(
      async (tx) => {
        assertNotEnded((await tx.query<VotingWindow>(WINDOW, [electionId])).rows[0]);
        return examine(tx, electionId, file);
      },
      { readOnly: true, isolation: "repeatable read" },
    );
    const listed = (of: (a: Accepted) => boolean) => x.accepted.filter(of).slice(0, PREVIEW_ROWS);
    const brief = (a: Accepted) => ({ row: a.row, nim: a.voter.nim, name: a.voter.name, voter_type: a.type });
    const changed = (a: Accepted) => ({ ...brief(a), changes: a.changes });
    return {
      ...report(hash, file, x),
      new_voters: listed((a) => !a.enrolled).map((a) => ({ ...brief(a), known: a.known })),
      overwritten_voters: listed(isOverwritten).map(changed),
      updated_voters: listed(isChanged).map(changed),
    };
  } catch (e) {
    // A file that can never be committed is not kept; after a failure of ours it can be previewed again.
    if (e instanceof ApiError && e.status < 500) await discard(path);
    throw e;
  }
}

/**
 * The import itself, in the caller's transaction (exported for the concurrency tests). A wait beyond the query timeout
 * (for the roll, the election, or a person another election is writing) has a clear answer here, because COMMIT has
 * not been sent. A timeout of the COMMIT is not caught: whether anything was imported is then unknown.
 */
export async function importInTx(tx: Tx, electionId: number, file: RollFile, hash: string, actor: Actor): Promise<ImportReport> {
  try {
    return await enrolFile(tx, electionId, file, hash, actor);
  } catch (e) {
    if (!isQueryTimeout(e)) throw e;
    throw serviceUnavailable(30, "IMPORT_BUSY", "Impor lain, perubahan data pemilih yang sama, atau penutupan pemilu ini masih berjalan. Tidak ada yang diimpor; tunggu sebentar, lalu unggah lagi.");
  }
}

async function enrolFile(tx: Tx, electionId: number, file: RollFile, hash: string, actor: Actor): Promise<ImportReport> {
  await lockRoll(tx, electionId);
  assertNotEnded(await lockElectionKeyShare(tx, electionId));
  const x = await examine(tx, electionId, file);
  const enrolled = await enrolVoters(tx, electionId, x.accepted.map((a) => a.voter), { existing: "keep" });
  // What really happened: another election may have added or changed a voter since the examination.
  for (const [i, e] of enrolled.entries()) {
    Object.assign(x.accepted[i], { known: e.before !== null, enrolled: !e.createdEnrolment, hasAccount: !e.createdAccount, changes: changesOf(e.before, e.after) } satisfies Partial<Accepted>);
  }
  const result = report(hash, file, x);
  await writeAudit(tx, {
    actorAccountId: actor.accountId,
    requestId: actor.requestId,
    action: "roll.import",
    entityType: "election",
    entityId: electionId,
    metadata: { content_hash: hash, ...result.summary },
  });
  return result;
}

export async function commitImport(electionId: number, path: string, expectedHash: string, actor: Actor): Promise<ImportReport> {
  try {
    const { bytes, hash } = await readUpload(path);
    if (hash !== expectedHash) throw conflict("IMPORT_CHANGED", "Isi berkas tidak sama dengan yang dipratinjau. Unggah dan pratinjau lagi.");
    const file = readRollFile(bytes);
    return await withTx((tx) => importInTx(tx, electionId, file, hash, actor), { retry: true });
  } catch (e) {
    if (e instanceof EnrolConflictError || e instanceof VoterAppearedError) {
      throw conflict("IMPORT_CONFLICT", "Pemilih atau akun lain dengan nim atau email yang sama baru saja dibuat. Tidak ada yang diimpor; unggah dan pratinjau lagi.");
    }
    throw e;
  } finally {
    await discard(path);
  }
}
