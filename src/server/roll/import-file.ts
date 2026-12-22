import "server-only";
import { CsvError, parse, type Options } from "csv-parse/sync";
import { isIdentifier, type EnrolRow, type VoterType } from "../enrol";
import { ApiError, unprocessable } from "../http/errors";

/**
 * Reading a voter roll CSV: bytes to rows, without a database. The format is documented in docs/import-format.md; a
 * change here changes that file. A file that cannot be read as a whole throws; a bad row is kept with its reasons.
 */
export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_ROWS = 20_000;
/** Blank rows count here: parsing millions of empty lines would take minutes. */
const MAX_LINES = 100_000;

export const REQUIRED_COLUMNS = ["nim", "name", "faculty", "study_program", "cohort_year"] as const;
export const OPTIONAL_COLUMNS = ["email", "phone", "voter_type"] as const;
type Column = (typeof REQUIRED_COLUMNS)[number] | (typeof OPTIONAL_COLUMNS)[number];
const COLUMNS: readonly string[] = [...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS];

/** Why a row is not imported, as shown to the admin. */
export const REASONS = {
  COLUMN_COUNT: "Baris ini lebih panjang dari baris judul, atau tidak memuat semua kolom wajib. Nilai yang memuat pemisah kolom harus diapit tanda kutip.",
  NIM_REQUIRED: "nim wajib diisi.",
  NIM_SCIENTIFIC:
    "nim berupa notasi ilmiah (misalnya 2,02E+09): aplikasi spreadsheet telah merusak angkanya. Atur kolom nim sebagai teks, isi ulang nomor aslinya, lalu simpan lagi.",
  NIM_INVALID: "nim hanya boleh berisi huruf, angka, dan tanda . _ / - (paling banyak 50 karakter, diawali huruf atau angka).",
  NIM_CASE: "nim ini muncul lebih dari sekali di berkas dengan huruf besar/kecil yang berbeda.",
  NIM_TAKEN: "nim ini sudah menjadi username akun lain.",
  NAME_REQUIRED: "name wajib diisi.",
  NAME_INVALID: "name terlalu panjang atau memuat karakter yang tidak valid.",
  FACULTY_INVALID: "faculty terlalu panjang atau memuat karakter yang tidak valid.",
  STUDY_PROGRAM_INVALID: "study_program terlalu panjang atau memuat karakter yang tidak valid.",
  COHORT_REQUIRED: "cohort_year wajib diisi untuk mahasiswa.",
  COHORT_INVALID: "cohort_year harus berupa tahun empat angka (1900-2200).",
  EMAIL_INVALID: "email tidak valid.",
  EMAIL_DUPLICATE: "email yang sama dipakai lebih dari satu pemilih pada impor ini (dari berkas, atau yang sudah tersimpan bila kolomnya kosong).",
  EMAIL_TAKEN: "email sudah digunakan akun lain.",
  PHONE_INVALID: "phone tidak valid: paling banyak 20 karakter dan bukan notasi ilmiah.",
  VOTER_TYPE_INVALID: "voter_type harus STUDENT, LECTURER, atau STAFF.",
} as const;
export type Reason = keyof typeof REASONS;

export type FileRow = {
  /** The row of the spreadsheet: the header is 1. */
  row: number;
  nim: string;
  /** Lower-cased email cell, or undefined when blank. Present on a bad row too, so it still counts as a duplicate. */
  email: string | undefined;
  /** What the file says about the voter; a blank cell is undefined and changes nothing. */
  voter: EnrolRow;
  typeGiven: boolean;
  reasons: Reason[];
};
export type RejectedRow = { row: number; nim: string; reasons: Reason[] };
export type RollFile = {
  delimiter: "," | ";";
  ignoredColumns: string[];
  /** Data rows, without blank ones. Always superseded + unreadable + rows. */
  totalRows: number;
  /** Rows replaced by a later row with the same identifier. */
  superseded: number[];
  /** Rows whose identifier cannot be trusted. */
  unreadable: RejectedRow[];
  /** Rows with a line break inside a cell: legitimate, or two stray quotes that swallowed the rows between them. */
  multiline: number[];
  /** One per identifier, some with reasons to refuse them. */
  rows: FileRow[];
};

const encodingError = () =>
  unprocessable("IMPORT_ENCODING", "Berkas harus berupa CSV dengan pengodean UTF-8. Di Excel pilih Simpan Sebagai > \"CSV UTF-8 (Comma delimited)\", lalu unggah lagi.");

function decode(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); // drops a byte-order mark
  } catch {
    throw encodingError();
  }
  if (text.includes("\u0000")) throw encodingError(); // UTF-16 without a mark
  return text;
}

const options = (delimiter: string): Options => ({ delimiter, record_delimiter: ["\r\n", "\n", "\r"], relax_column_count: true, trim: true });

/** The delimiter that splits the header into more columns; a comma when neither does. */
function detectDelimiter(text: string): "," | ";" {
  const width = (delimiter: string) => {
    try {
      return (parse(text, { ...options(delimiter), to: 1 }) as string[][])[0]?.length ?? 0;
    } catch {
      return 0; // a quote that makes no sense with this delimiter
    }
  };
  return width(";") > width(",") ? ";" : ",";
}

function readHeader(cells: string[]): { index: Map<Column, number>; ignored: string[] } {
  const index = new Map<Column, number>();
  const ignored: string[] = [];
  for (const [i, cell] of cells.entries()) {
    const name = cell.trim().toLowerCase();
    if (!COLUMNS.includes(name)) {
      ignored.push(cell.trim().slice(0, 100) || `(kolom ${i + 1})`);
    } else if (index.has(name as Column)) {
      throw unprocessable("IMPORT_HEADER", `Kolom '${name}' muncul lebih dari sekali di baris judul.`, { duplicate: name });
    } else {
      index.set(name as Column, i);
    }
  }
  const missing = REQUIRED_COLUMNS.filter((c) => !index.has(c));
  if (missing.length > 0) {
    throw unprocessable("IMPORT_HEADER", `Kolom ${missing.map((c) => `'${c}'`).join(", ")} wajib ada di CSV. Pemisah kolom harus koma atau titik koma.`, { missing });
  }
  return { index, ignored };
}

/** Surrounding spaces go; a line break or tab inside a cell becomes a space. */
const clean = (v: string) => v.replace(/\s*[\r\n\t]+\s*/g, " ").trim();
const SCIENTIFIC = /^[+-]?\d+(?:[.,]\d+)?[eE][+-]?\d+$/;
const UNUSABLE = /[\u0000-\u001f\u007f\ufffd]/;
const MAX_TEXT = 255;
const VOTER_TYPES: readonly string[] = ["STUDENT", "LECTURER", "STAFF"];
/** ASCII only, so that PostgreSQL's lower() and ours agree on what is the same address. */
const EMAIL = /^[!-?A-~]+@[!-?A-~]+$/;

function identifierReason(nim: string): Reason | null {
  if (!nim) return "NIM_REQUIRED";
  if (SCIENTIFIC.test(nim)) return "NIM_SCIENTIFIC";
  return isIdentifier(nim) ? null : "NIM_INVALID";
}

function readRow(row: number, nim: string, cell: (c: Column) => string): FileRow {
  const reasons: Reason[] = [];
  const text = (c: Column, invalid: Reason): string | undefined => {
    const v = cell(c);
    if (v.length > MAX_TEXT || UNUSABLE.test(v)) reasons.push(invalid);
    return v || undefined;
  };
  const name = text("name", "NAME_INVALID");
  if (!name) reasons.push("NAME_REQUIRED");
  const facultyName = text("faculty", "FACULTY_INVALID");
  const studyProgramName = text("study_program", "STUDY_PROGRAM_INVALID");

  const type = cell("voter_type").toUpperCase();
  if (type && !VOTER_TYPES.includes(type)) reasons.push("VOTER_TYPE_INVALID");
  const voterType = (type || "STUDENT") as VoterType;

  const cohort = cell("cohort_year");
  if (!cohort && voterType === "STUDENT") reasons.push("COHORT_REQUIRED");
  if (cohort && (!/^\d{4}$/.test(cohort) || Number(cohort) < 1900 || Number(cohort) > 2200)) reasons.push("COHORT_INVALID");

  const email = cell("email") || undefined;
  if (email && (email.length > MAX_TEXT || !EMAIL.test(email))) reasons.push("EMAIL_INVALID");
  const phone = cell("phone") || undefined;
  if (phone && (phone.length > 20 || UNUSABLE.test(phone) || SCIENTIFIC.test(phone))) reasons.push("PHONE_INVALID");

  return {
    row,
    nim,
    email: email?.toLowerCase(),
    voter: { nim, name: name ?? "", voterType, facultyName, studyProgramName, cohortYear: cohort ? Number(cohort) : undefined, email, phone },
    typeGiven: type !== "",
    reasons,
  };
}

export function readRollFile(bytes: Uint8Array): RollFile {
  if (bytes.byteLength > MAX_BYTES) throw new ApiError(413, "IMPORT_TOO_LARGE", "Ukuran berkas melebihi 10 MB.");
  const text = decode(bytes);
  if (!/\S/.test(text)) throw unprocessable("IMPORT_EMPTY", "Berkas kosong.");
  const delimiter = detectDelimiter(text);

  let header: ReturnType<typeof readHeader> | undefined;
  let width = 0;
  /** A spreadsheet may leave out trailing blank cells: a row may end after the last required column. */
  let shortest = 0;
  let row = 0;
  let totalRows = 0;
  const superseded: number[] = [];
  const unreadable: RejectedRow[] = [];
  const multiline: number[] = [];
  const last = new Map<string, { row: number; cells: string[] }>();
  const onRecord = (cells: string[]): null => {
    row++;
    if (!header) {
      header = readHeader(cells);
      width = cells.length;
      shortest = 1 + Math.max(...REQUIRED_COLUMNS.map((c) => header!.index.get(c)!));
      return null;
    }
    if (row > MAX_LINES) throw unprocessable("IMPORT_TOO_MANY_ROWS", "Berkas memuat terlalu banyak baris kosong. Hapus baris kosong lalu simpan lagi.", { limit: MAX_LINES });
    if (cells.every((c) => c.trim() === "")) return null;
    if (++totalRows > MAX_ROWS) {
      throw unprocessable("IMPORT_TOO_MANY_ROWS", `Satu berkas memuat paling banyak ${MAX_ROWS} baris. Bagi menjadi beberapa berkas: impor tidak pernah menghapus pemilih.`, { limit: MAX_ROWS });
    }
    if (cells.some((c) => /[\r\n]/.test(c.trim()))) multiline.push(row);
    const nim = clean(cells[header.index.get("nim")!] ?? "");
    const reason = cells.length <= width && cells.length >= shortest ? identifierReason(nim) : "COLUMN_COUNT";
    if (reason) {
      unreadable.push({ row, nim: nim.slice(0, 50), reasons: [reason] });
      return null;
    }
    const earlier = last.get(nim);
    if (earlier) superseded.push(earlier.row);
    last.set(nim, { row, cells });
    return null;
  };
  try {
    parse(text, { ...options(delimiter), on_record: onRecord });
  } catch (e) {
    if (!(e instanceof CsvError)) throw e;
    const line = (e as { lines?: number }).lines;
    throw unprocessable("IMPORT_CSV", `CSV tidak valid${line ? ` di sekitar baris ${line}` : ""}: periksa tanda kutip yang tidak berpasangan.`, line ? { line } : undefined);
  }
  if (!header || totalRows === 0) throw unprocessable("IMPORT_EMPTY", "CSV tidak berisi data.");

  const { index, ignored } = header as ReturnType<typeof readHeader>;
  const rows = [...last].map(([nim, r]) => {
    return readRow(r.row, nim, (c) => {
      const i = index.get(c);
      return i === undefined ? "" : clean(r.cells[i] ?? "");
    });
  });
  const spellings = new Map<string, number>();
  const folded = (r: FileRow) => r.nim.toLowerCase();
  for (const r of rows) spellings.set(folded(r), (spellings.get(folded(r)) ?? 0) + 1);
  for (const r of rows) if (spellings.get(folded(r))! > 1) r.reasons.push("NIM_CASE");
  return { delimiter, ignoredColumns: ignored, totalRows, superseded: superseded.sort((a, b) => a - b), unreadable, multiline, rows: rows.sort((a, b) => a.row - b.row) };
}

/**
 * The template: the header alone, because an example row left in place would be enrolled as a voter. Semicolons, which
 * a spreadsheet with Indonesian settings splits into columns, and a byte-order mark so that it saves UTF-8 again.
 */
export const templateCsv = () => `\ufeff${COLUMNS.join(";")}\r\n`;
