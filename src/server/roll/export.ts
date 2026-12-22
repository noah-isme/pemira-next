import "server-only";
import type { Actor } from "../adminuser";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { withTx } from "../db";
import { notFound, unprocessable } from "../http/errors";
import { storage } from "../storage";
import { pngSize, xlsxResponse, type Cell, type Column, type Picture } from "../xlsx";
import { readRoll, type RollFilter } from "./queries";

/**
 * The roll workbook and the signature sheets (plan step 26). Each export reads its rows and writes its audit row in
 * one transaction, which ends before the first byte is sent: no connection is held while a client downloads.
 * Neither carries a number per candidate, nor anything about a candidate.
 */
const JAKARTA_MS = 7 * 3_600_000;
const jakarta = (d: Date) => new Date(d.getTime() + JAKARTA_MS).toISOString();
/** `02/01/2006 15:04` in UTC+7, as Go writes it; text, so no spreadsheet reinterprets it. */
export function wib(d: Date | null): string {
  if (!d) return "";
  const s = jakarta(d);
  return `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)} ${s.slice(11, 16)}`;
}
const stamp = () => jakarta(now()).slice(0, 19).replace(/[-:]/g, "").replace("T", "_");

const ROLL_COLUMNS: Column[] = (
  [
    ["No", 5], ["NIM", 15], ["Nama", 30], ["Tipe", 12], ["Fakultas", 20], ["Program Studi", 25], ["Angkatan", 10], ["Semester", 10],
    ["Status Akademik", 15], ["Email", 30], ["Status DPT", 12], ["Metode Voting", 12], ["Sudah Memilih", 15], ["Waktu Memilih", 20],
    ["Login Terakhir", 20], ["Blacklist", 10], ["Tanda Tangan", 40],
  ] as const
).map(([header, width]) => ({ header, width }));

const exported = (actor: Actor, action: string, electionId: number, metadata: Record<string, unknown>) => ({
  actorAccountId: actor.accountId,
  requestId: actor.requestId,
  action,
  entityType: "election",
  entityId: electionId,
  metadata,
});

const electionNotFound = () => notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");

export async function exportRoll(electionId: number, filter: RollFilter, actor: Actor): Promise<Response> {
  const roll = await withTx(async (tx) => {
    if ((await tx.query("SELECT 1 FROM elections WHERE id = $1", [electionId])).rows.length === 0) throw electionNotFound();
    const rows = await readRoll(tx, electionId, filter);
    const used = Object.entries(filter).filter(([, v]) => v !== "" && v !== null).map(([k]) => k);
    await writeAudit(tx, exported(actor, "roll.export", electionId, { rows: rows.length, filters: used }));
    return rows;
  });
  function* rows(): Generator<Cell[]> {
    let n = 0;
    for (const v of roll) {
      yield [
        ++n, v.nim, v.name, v.voter_type, v.faculty_name, v.study_program_name, v.cohort_year ?? 0, v.semester ?? 0, v.academic_status, v.email,
        v.status, v.voting_method, v.has_voted ? "Sudah" : "Belum", wib(v.voted_at), wib(v.last_login_at), v.is_blacklisted ? "Ya" : "Tidak",
        v.signed ? "Ya" : "Tidak",
      ];
    }
  }
  return xlsxResponse({ name: "DPT", columns: ROLL_COLUMNS, rows: rows() }, `DPT_Election_${electionId}_${stamp()}.xlsx`);
}

export const SHEET_LIMIT = 200;
export type SheetGroup = { tpsId: number } | { facultyCode: string };

const SHEET_COLUMNS: Column[] = (
  [["No", 5], ["NIM", 15], ["Nama", 30], ["Tipe", 12], ["Fakultas", 20], ["Program Studi", 25], ["Metode", 10], ["Waktu Memilih", 20], ["Tanda Tangan", 32]] as const
).map(([header, width]) => ({ header, width }));

type Signed = {
  nim: string;
  name: string;
  voter_type: string | null;
  faculty_name: string | null;
  study_program_name: string | null;
  voting_method: string;
  voted_at: Date;
  path: string;
};

/**
 * The voters of one station or faculty who signed, with their signature images. At most 200 per file: a larger group
 * is refused with the number of parts, and asked for part by part. "Of a station": voted there, or, for an online
 * voter, has it as the preferred station.
 */
export async function exportSignatures(electionId: number, group: SheetGroup, part: number | null, actor: Actor): Promise<Response> {
  const [condition, value, label] =
    "tpsId" in group
      ? ["coalesce(vs.tps_id, ev.tps_id) = $2", group.tpsId, `TPS_${group.tpsId}`]
      : ["v.faculty_code = $2", group.facultyCode, `Fakultas_${group.facultyCode.replace(/[^0-9A-Za-z_-]/g, "_")}`];
  const from = `FROM voter_status vs
    JOIN election_voters ev ON ev.election_id = vs.election_id AND ev.voter_id = vs.voter_id
    JOIN voters v ON v.id = vs.voter_id
   WHERE vs.election_id = $1 AND ${condition} AND vs.has_voted AND vs.digital_signature_path IS NOT NULL`;
  const signed = await withTx(
    async (tx) => {
      const exists =
        "tpsId" in group
          ? await tx.query("SELECT 1 FROM tps WHERE election_id = $1 AND id = $2", [electionId, group.tpsId])
          : await tx.query("SELECT 1 FROM elections WHERE id = $1", [electionId]);
      if (exists.rows.length === 0) throw "tpsId" in group ? notFound("TPS_NOT_FOUND", "TPS tidak ditemukan.") : electionNotFound();
      const total = (await tx.query<{ n: number }>(`SELECT count(*) AS n ${from}`, [electionId, value])).rows[0].n;
      const parts = Math.max(1, Math.ceil(total / SHEET_LIMIT));
      if (part === null && total > SHEET_LIMIT) {
        throw unprocessable("SHEET_TOO_LARGE", `Satu lembar tanda tangan memuat paling banyak ${SHEET_LIMIT} pemilih. Unduh per bagian.`, { total, limit: SHEET_LIMIT, parts });
      }
      if (part !== null && part > parts) throw notFound("SHEET_PART_NOT_FOUND", "Bagian lembar tanda tangan tidak ditemukan.");
      const { rows } = await tx.query<Signed>(
        `SELECT v.nim, v.name, v.voter_type, v.faculty_name, v.study_program_name, vs.voting_method::text AS voting_method, vs.voted_at,
                vs.digital_signature_path AS path ${from} ORDER BY v.nim LIMIT ${SHEET_LIMIT} OFFSET $3`,
        [electionId, value, ((part ?? 1) - 1) * SHEET_LIMIT],
      );
      await writeAudit(
        tx,
        exported(actor, "roll.signatures_export", electionId, {
          rows: rows.length,
          ...("tpsId" in group ? { tps_id: group.tpsId } : { faculty_code: group.facultyCode }),
          ...(part !== null ? { part, parts } : {}),
        }),
      );
      return rows;
    },
    { isolation: "repeatable read" },
  );

  // One image in memory at a time; rows come after the pictures, so a missing file is noted in its cell.
  const missing = new Set<number>();
  async function* pictures(): AsyncGenerator<Picture> {
    for (const [row, v] of signed.entries()) {
      const file = await storage().download("signatures", v.path);
      const png = file && new Uint8Array(file.body);
      if (png && pngSize(png)) yield { row, column: SHEET_COLUMNS.length - 1, png };
      else missing.add(row);
    }
  }
  function* rows(): Generator<Cell[]> {
    for (const [i, v] of signed.entries()) {
      yield [i + 1, v.nim, v.name, v.voter_type, v.faculty_name, v.study_program_name, v.voting_method, wib(v.voted_at), missing.has(i) ? "Berkas tidak tersedia" : null];
    }
  }
  return xlsxResponse(
    { name: "Tanda Tangan", columns: SHEET_COLUMNS, rows: rows(), pictures: pictures(), rowHeight: 60 },
    `Tanda_Tangan_Election_${electionId}_${label}${part !== null ? `_Bagian_${part}` : ""}_${stamp()}.xlsx`,
  );
}
