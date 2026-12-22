import "server-only";
import { asObject, bool, int, invalidBody, str, type Body } from "../election/admin-http";
import { isIdentifier, type VoterFields, type VoterType } from "../enrol";
import { badRequest, unprocessable } from "../http/errors";
import { parsePositiveId } from "../params";
import type { RollStatus, StoredStatus, UpsertRow, VoterEdit } from "./admin";
import type { SheetGroup } from "./export";
import { ACTIVATION_STATUSES, NO_FILTER, type RollFilter } from "./queries";

/** Request decoding of the voter roll handlers, with Go's codes and messages. */
const VOTER_TYPES = ["STUDENT", "LECTURER", "STAFF"] as const;
const STATUSES = ["PENDING", "VERIFIED", "REJECTED", "VOTED", "BLOCKED"] as const;
const METHODS = ["ONLINE", "TPS"] as const;
const ACADEMIC = ["ACTIVE", "GRADUATED", "ON_LEAVE", "DROPPED", "INACTIVE"] as const;
const MAX_TEXT = 255;

const oneOf = <T extends string>(allowed: readonly T[], v: string): T | null => allowed.find((a) => a === v) ?? null;

/** A path id. Go's electionvoter handlers say "ID tidak valid", the dpt ones name the parameter. */
export function idParam(v: string, message = "ID tidak valid", code = "VALIDATION_ERROR"): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest(code, message);
  return id;
}

/** The election and enrolment of a dpt handler (GET, PUT, DELETE of one voter). */
export const voterParams = (p: { electionID: string; voterID: string }) => ({
  electionId: idParam(p.electionID, "electionID tidak valid."),
  enrolmentId: idParam(p.voterID, "voterID tidak valid."),
});

/** The group of a signature sheet: exactly one of `tps_id` and `faculty_code`, and optionally `part`. */
export function sheetRequest(url: URL): { group: SheetGroup; part: number | null } {
  const tps = queryText(url, "tps_id");
  const facultyCode = queryText(url, "faculty_code");
  if (Boolean(tps) === Boolean(facultyCode)) throw badRequest("VALIDATION_ERROR", "Isi salah satu: tps_id atau faculty_code.");
  const part = queryText(url, "part");
  return {
    group: tps ? { tpsId: idParam(tps, "tps_id tidak valid.") } : { facultyCode },
    part: part ? idParam(part, "part tidak valid.") : null,
  };
}

/** Query text; a NUL, which PostgreSQL cannot hold, is dropped. */
const queryText = (url: URL, k: string) => (url.searchParams.get(k) ?? "").replaceAll("\u0000", "").trim();

/** A whole number of a query, or null when absent or malformed (Go ignores what it cannot parse). */
const wholeNumber = (v: string | null): number | null => (v && /^\d{1,9}$/.test(v) ? Number(v) : null);

export function rollFilter(url: URL): RollFilter {
  const text = (k: string) => queryText(url, k);
  const activation = text("activation_status").toUpperCase();
  const f: RollFilter = {
    search: text("search"),
    voterType: text("voter_type").toUpperCase(),
    status: text("status").toUpperCase(),
    votingMethod: text("voting_method").toUpperCase(),
    facultyCode: text("faculty_code"),
    studyProgramCode: text("study_program_code"),
    cohortYear: wholeNumber(url.searchParams.get("cohort_year")),
    tpsId: parsePositiveId(url.searchParams.get("tps_id") ?? undefined),
    activation: oneOf(ACTIVATION_STATUSES, activation) ?? "",
  };
  if (activation && !f.activation) throw badRequest("VALIDATION_ERROR", "Filter tidak valid");
  if ((f.status && !oneOf(STATUSES, f.status)) || (f.votingMethod && !oneOf(METHODS, f.votingMethod))) {
    throw badRequest("VALIDATION_ERROR", "Filter tidak valid");
  }
  return f;
}

const only = (body: Body, keys: readonly string[]) => {
  const unknown = Object.keys(body).find((k) => !keys.includes(k));
  if (unknown !== undefined) throw badRequest("VALIDATION_ERROR", `${unknown} tidak dikenal.`, { field: unknown });
};

/**
 * The voters whose activation codes are issued or revoked, with the names of the list's query. Unlike there, nothing
 * is ignored: a filter that is misspelt or blank would otherwise reach the whole election. `{}` is the whole election.
 */
function codeFilter(value: unknown): RollFilter {
  if (value === null) throw badRequest("VALIDATION_ERROR", "filter tidak valid.", { field: "filter" });
  const body = asObject(value);
  const invalid = (field: string) => badRequest("VALIDATION_ERROR", `${field} tidak valid.`, { field });
  const text = (key: string) => {
    const v = str(body, key)?.trim() ?? "";
    if (v.length > MAX_TEXT || v.includes("\u0000")) throw invalid(key);
    return v;
  };
  const choice = <T extends string>(key: string, allowed: readonly T[]): T | "" => {
    const v = text(key).toUpperCase();
    const known = oneOf(allowed, v);
    if (v && !known) throw invalid(key);
    return known ?? "";
  };
  only(body, ["search", "voter_type", "status", "voting_method", "faculty_code", "study_program_code", "cohort_year", "tps_id"]);
  const blank = Object.keys(body).find((k) => body[k] === null || (typeof body[k] === "string" && !body[k].trim()));
  if (blank !== undefined) throw invalid(blank);
  const cohortYear = int(body, "cohort_year");
  if (cohortYear !== null && (cohortYear < 1900 || cohortYear > 2200)) throw invalid("cohort_year");
  return {
    ...NO_FILTER,
    search: text("search"),
    voterType: choice("voter_type", VOTER_TYPES),
    status: choice("status", STATUSES),
    votingMethod: choice("voting_method", METHODS),
    facultyCode: text("faculty_code"),
    studyProgramCode: text("study_program_code"),
    cohortYear,
    tpsId: stationId(body, invalid) ?? null,
  };
}

/** `{filter}`; without one, the whole election. `count_only` asks how many codes there would be. */
export function issueInput(body: Body): { filter: RollFilter; countOnly: boolean } {
  only(body, ["filter", "count_only"]);
  // Not read as "issue them": null is no answer to whether only a count is wanted.
  if (body.count_only === null) throw badRequest("VALIDATION_ERROR", "count_only tidak valid.", { field: "count_only" });
  return { filter: codeFilter(body.filter), countOnly: bool(body, "count_only") ?? false };
}

/** `{batch_id}` or `{filter}`, exactly one, and the count the admin has confirmed. */
export function revokeInput(body: Body): { target: { batchId: string } | { filter: RollFilter }; confirmed: number | null } {
  only(body, ["batch_id", "filter", "confirm_count"]);
  const batchId = str(body, "batch_id");
  const hasFilter = body.filter !== undefined;
  if ((batchId !== null) === hasFilter) throw badRequest("VALIDATION_ERROR", "Isi salah satu: batch_id atau filter.");
  if (batchId !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(batchId)) throw badRequest("VALIDATION_ERROR", "batch_id tidak valid.", { field: "batch_id" });
  const confirmed = int(body, "confirm_count");
  if (confirmed !== null && confirmed < 0) throw badRequest("VALIDATION_ERROR", "confirm_count tidak valid.", { field: "confirm_count" });
  return { target: batchId !== null ? { batchId: batchId.toLowerCase() } : { filter: codeFilter(body.filter) }, confirmed };
}

export const allVotersFilter = (url: URL) => ({
  faculty: queryText(url, "faculty"),
  studyProgram: queryText(url, "study_program"),
  search: queryText(url, "search"),
  cohortYear: wholeNumber(url.searchParams.get("cohort_year")),
});

const TEXT_FIELDS = {
  email: "email",
  phone: "phone",
  faculty_code: "facultyCode",
  faculty_name: "facultyName",
  study_program_code: "studyProgramCode",
  study_program_name: "studyProgramName",
} as const;

/** The voter's own fields in a body. Absent, null and "-" (what a page shows for no value) are not given; an empty text clears the field if `blank` says so. */
function voterFields(body: Body, blank: "clears" | "ignored", invalid: (field: string) => Error): VoterFields {
  const out: VoterFields = {};
  for (const [key, field] of Object.entries(TEXT_FIELDS)) {
    const v = str(body, key)?.trim();
    if (v === undefined || v === "-" || (v === "" && blank === "ignored")) continue;
    if (v.length > (key === "phone" ? 20 : MAX_TEXT) || v.includes("\u0000")) throw invalid(key);
    out[field] = v || null;
  }
  const name = str(body, "name")?.trim();
  if (name !== undefined && name !== "-") {
    if (!name || name.length > MAX_TEXT || name.includes("\u0000")) throw invalid("name");
    out.name = name;
  }
  const cohort = int(body, "cohort_year");
  if (cohort !== null) {
    if (cohort < 1900 || cohort > 2200) throw invalid("cohort_year");
    out.cohortYear = cohort;
  }
  const semester = int(body, "semester");
  if (semester !== null) {
    if (semester < 1 || semester > 20) throw invalid("semester");
    out.semester = semester;
  }
  const academic = str(body, "academic_status")?.trim().toUpperCase();
  if (academic) {
    if (!oneOf(ACADEMIC, academic)) throw invalid("academic_status");
    out.academicStatus = academic;
  }
  return out;
}

export function upsertInput(body: Body): UpsertRow {
  const invalid = (field: string) => badRequest("VALIDATION_ERROR", "Data wajib diisi atau tidak valid", { field });
  const bare = () => badRequest("VALIDATION_ERROR", "Data wajib diisi atau tidak valid");
  const nim = (str(body, "nim") ?? "").trim();
  const given = (str(body, "voter_type") ?? "").trim().toUpperCase();
  const voterType = oneOf(VOTER_TYPES, given) ?? undefined;
  if (!nim || (given && !voterType) || ["", "-"].includes((str(body, "name") ?? "").trim())) throw bare();
  if (!isIdentifier(nim)) throw invalid("nim");
  const fields = voterFields(body, "ignored", invalid);
  const status = (str(body, "status") ?? "").trim().toUpperCase();
  // VOTED and BLOCKED too: neither can be entered through a form.
  if (status && !["PENDING", "VERIFIED", "REJECTED"].includes(status)) throw invalid("status");
  const method = (str(body, "voting_method") ?? "").trim().toUpperCase();
  if (method && !oneOf(METHODS, method)) throw invalid("voting_method");
  return {
    ...fields,
    nim,
    name: fields.name!,
    voterType,
    status: (status || undefined) as StoredStatus | undefined,
    votingMethod: oneOf(METHODS, method) ?? undefined,
    tpsId: stationId(body, invalid),
  };
}

function stationId(body: Body, invalid: (field: string) => Error): number | undefined {
  const v = int(body, "tps_id");
  if (v !== null && v < 1) throw invalid("tps_id");
  return v ?? undefined;
}

function editedType(body: Body, invalid: (field: string) => Error): VoterType | undefined {
  const v = str(body, "voter_type")?.trim().toUpperCase();
  if (v === undefined || v === "") return undefined;
  const type = oneOf(VOTER_TYPES, v);
  if (!type) throw invalid("voter_type");
  return type;
}

/** PATCH: Go's four fields, and the voter's own fields the edit page sends along (Go drops them silently). */
export function patchInput(body: Body): VoterEdit {
  const refused = () => badRequest("VALIDATION_ERROR", "status / voting_method tidak valid");
  const invalid = (field: string) => badRequest("VALIDATION_ERROR", `${field} tidak valid`, { field });
  const status = str(body, "status")?.trim().toUpperCase();
  const method = str(body, "voting_method")?.trim().toUpperCase();
  const edit: VoterEdit = { fields: voterFields(body, "clears", invalid), voterType: editedType(body, invalid), tpsId: stationId(body, invalid) };
  if (status !== undefined) edit.status = (oneOf(STATUSES, status) as RollStatus | null) ?? undefined;
  if (method !== undefined) edit.votingMethod = oneOf(METHODS, method) ?? undefined;
  if ((status !== undefined && !edit.status) || (method !== undefined && !edit.votingMethod)) throw refused();
  return edit;
}

/** PUT: the voter's fields, type, method and eligibility. */
export function putInput(body: Body): VoterEdit {
  const invalid = (field: string) => unprocessable("VALIDATION_ERROR", `${field} tidak valid.`, { field });
  const edit: VoterEdit = { fields: voterFields(body, "clears", invalid), voterType: editedType(body, invalid) };
  const method = str(body, "voting_method")?.trim().toUpperCase();
  if (method !== undefined) {
    const known = oneOf(METHODS, method);
    if (!known) throw unprocessable("INVALID_VOTING_METHOD", "voting_method harus ONLINE atau TPS.");
    edit.votingMethod = known;
  }
  const eligible = bool(body, "is_eligible");
  if (eligible !== null) edit.isEligible = eligible;
  return edit;
}

/** The optional `{reason}` of a blacklist: Go accepts an empty body. */
export async function blacklistReason(req: Request): Promise<string | null> {
  const text = await req.text();
  if (!text.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidBody();
  }
  const reason = str(asObject(parsed), "reason")?.trim();
  if (!reason) return null;
  if (reason.length > 500) throw badRequest("VALIDATION_ERROR", "reason terlalu panjang.", { field: "reason" });
  return reason;
}
