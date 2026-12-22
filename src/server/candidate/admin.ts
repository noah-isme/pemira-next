import "server-only";
import { randomUUID } from "node:crypto";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query, sqlState, withTx, type Tx } from "../db";
import { lockElectionForUpdate, type LockedElection } from "../locks";
import { publishedStats, type CandidateStats } from "../results/publication";
import { storage, StorageError, type StorageClient } from "../storage";
import { objectPath, removeQuietly, type MediaSlot, type MediaType } from "./media";
import {
  CandidateMediaNotFoundError,
  CandidateNotFoundError,
  COLUMNS,
  toDetail,
  type CandidateMediaLinks,
  type CandidateRow,
  type MainProgram,
  type Pagination,
  type PublicCandidateDetail,
  type SocialLink,
} from "./public";

/**
 * Admin candidate management (port of pemira-api/internal/candidate/admin_http_handler.go, service.go and
 * repository_pgx.go). Every change writes an audit row in its own transaction.
 *
 * Secrecy (DEV-K1..K5): `stats` exists only once the election's results are published, and comes from the publication
 * function (../results/publication.ts).
 * No candidate QR codes (C5, DEV-K6).
 *
 * Once voting has opened (DEV-K7, DEV-K9): no delete, no unpublish, and no status change away from a status
 * that results count. Every write of `status` holds the election row FOR UPDATE, so it cannot interleave with
 * another status write or with the opening itself.
 */
export const CANDIDATE_STATUSES = ["PENDING", "APPROVED", "PUBLISHED", "DRAFT", "HIDDEN", "REJECTED", "WITHDRAWN", "ARCHIVED"] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];
export const isStatus = (v: string): v is CandidateStatus => (CANDIDATE_STATUSES as readonly string[]).includes(v);

export class ElectionNotFoundError extends Error {
  constructor() {
    super("election not found");
    this.name = "ElectionNotFoundError";
  }
}
export class CandidateNumberTakenError extends Error {
  constructor() {
    super("candidate number already used");
    this.name = "CandidateNumberTakenError";
  }
}
export class CandidateLockedError extends Error {
  constructor(readonly action: "delete" | "unpublish" | "status") {
    super(`refused after voting opened: ${action}`);
    this.name = "CandidateLockedError";
  }
}

export type MediaMeta = { id: string; slot: string; label: string; content_type: string; size: number; created_at: Date };
export type AdminCandidate = PublicCandidateDetail & { media_files?: MediaMeta[]; stats?: CandidateStats };

/** Fields of a create or update; `undefined` is "not given" (Go: a nil pointer). */
export type CandidateInput = {
  number?: number;
  name?: string;
  photo_url?: string;
  short_bio?: string;
  long_bio?: string;
  tagline?: string;
  faculty_name?: string;
  study_program_name?: string;
  cohort_year?: number;
  vision?: string;
  missions?: string[];
  main_programs?: MainProgram[];
  media?: CandidateMediaLinks;
  social_links?: SocialLink[];
  status?: CandidateStatus;
};

const WRITABLE = [
  "number",
  "name",
  "photo_url",
  "short_bio",
  "long_bio",
  "tagline",
  "faculty_name",
  "study_program_name",
  "cohort_year",
  "vision",
  "missions",
  "main_programs",
  "media",
  "social_links",
  "status",
] as const;
const JSONB = new Set<string>(["missions", "main_programs", "media", "social_links"]);

/** Column names and parameters of the given fields, in a fixed order (names from WRITABLE only). */
function assignments(input: CandidateInput): { columns: string[]; values: unknown[] } {
  const columns = WRITABLE.filter((k) => input[k] !== undefined);
  return { columns, values: columns.map((k) => (JSONB.has(k) ? JSON.stringify(input[k]) : input[k])) };
}

function numberTaken(e: unknown): never {
  if (sqlState(e) === "23505") throw new CandidateNumberTakenError();
  throw e;
}

// ------------------------------------------------------------------------------------------------- reads

export async function listCandidates(
  electionId: number,
  opts: { search?: string; status?: CandidateStatus; page: number; limit: number },
): Promise<{ items: AdminCandidate[]; pagination: Pagination }> {
  const params: unknown[] = [electionId];
  let where = "election_id = $1 AND deleted_at IS NULL";
  if (opts.status) {
    params.push(opts.status);
    where += ` AND status::text = $${params.length}`;
  }
  if (opts.search) {
    params.push(`%${opts.search}%`);
    where += ` AND (name ILIKE $${params.length} OR tagline ILIKE $${params.length})`;
  }
  const total = (await query<{ n: number }>(`SELECT count(*) AS n FROM candidates WHERE ${where}`, params)).rows[0].n;
  const offset = (BigInt(opts.page) - BigInt(1)) * BigInt(opts.limit);
  const rows = (
    await query<CandidateRow>(`SELECT ${COLUMNS} FROM candidates WHERE ${where} ORDER BY number ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [
      ...params,
      opts.limit,
      offset.toString(),
    ])
  ).rows;
  return {
    items: await withStats(electionId, rows.map(toDetail)),
    pagination: { page: opts.page, limit: opts.limit, total_items: total, total_pages: Math.ceil(total / opts.limit) },
  };
}

async function withStats(electionId: number, items: AdminCandidate[]): Promise<AdminCandidate[]> {
  const stats = await publishedStats(electionId);
  return stats ? items.map((c) => ({ ...c, ...(stats.has(c.id) ? { stats: stats.get(c.id)! } : {}) })) : items;
}

async function candidateRow(electionId: number, candidateId: number): Promise<CandidateRow> {
  const c = (await query<CandidateRow>(`SELECT ${COLUMNS} FROM candidates WHERE election_id = $1 AND id = $2 AND deleted_at IS NULL`, [electionId, candidateId])).rows[0];
  if (!c) throw new CandidateNotFoundError();
  return c;
}

/** The detail with its gallery files (the profile photo is `photo_url`/`photo_media_id`, not a gallery file). */
export async function getCandidate(electionId: number, candidateId: number): Promise<AdminCandidate> {
  const c = await candidateRow(electionId, candidateId);
  const files = (
    await query<MediaMeta>(
      `SELECT id::text AS id, slot, file_name AS label, content_type, size_bytes AS size, created_at
         FROM candidate_media WHERE candidate_id = $1 AND slot <> 'profile' ORDER BY created_at DESC, id`,
      [c.id],
    )
  ).rows;
  const { social_links, status, ...rest } = toDetail(c);
  return (await withStats(electionId, [{ ...rest, ...(files.length > 0 ? { media_files: files } : {}), social_links, status }]))[0];
}

// ------------------------------------------------------------------------------------------------- writes

const audit = (tx: Tx, actorAccountId: number, action: string, candidateId: number, metadata: Record<string, unknown>) =>
  writeAudit(tx, { actorAccountId, action, entityType: "candidate", entityId: candidateId, metadata });

export async function createCandidate(electionId: number, input: CandidateInput & { number: number; name: string }, actor: number): Promise<AdminCandidate> {
  // Go's defaults: empty strings and lists, status PENDING.
  const full: CandidateInput = {
    photo_url: "",
    short_bio: "",
    long_bio: "",
    tagline: "",
    faculty_name: "",
    study_program_name: "",
    vision: "",
    missions: [],
    main_programs: [],
    media: {},
    social_links: [],
    status: "PENDING",
    ...input,
  };
  const { columns, values } = assignments(full);
  try {
    return await withTx(async (tx) => {
      if ((await tx.query("SELECT 1 FROM elections WHERE id = $1", [electionId])).rows.length === 0) throw new ElectionNotFoundError();
      const taken = await tx.query("SELECT 1 FROM candidates WHERE election_id = $1 AND number = $2 AND deleted_at IS NULL", [electionId, input.number]);
      if (taken.rows.length > 0) throw new CandidateNumberTakenError();
      const c = (
        await tx.query<CandidateRow>(
          `INSERT INTO candidates (election_id, ${columns.join(", ")}) VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(", ")}) RETURNING ${COLUMNS}`,
          [electionId, ...values],
        )
      ).rows[0];
      await audit(tx, actor, "candidate.create", c.id, { election_id: electionId, status: c.status });
      return toDetail(c);
    });
  } catch (e) {
    // A soft-deleted candidate still holds its number (ux_candidates_election_number is not partial).
    return numberTaken(e);
  }
}

/** Voting has opened: by the election's own record, by its voting start, or because votes exist. */
export async function votingHasOpened(tx: Tx, e: LockedElection): Promise<boolean> {
  if (e.sealed_at || e.admin_closed_at) return true;
  if (["VOTING_OPEN", "VOTING_CLOSED", "CLOSED", "RECAP", "ARCHIVED"].includes(e.status)) return true;
  if (e.voting_start_at && e.voting_start_at.getTime() <= now().getTime()) return true;
  const voted = await tx.query("SELECT 1 FROM voter_status WHERE election_id = $1 AND has_voted LIMIT 1", [e.id]);
  if (voted.rows.length > 0) return true;
  return (await tx.query("SELECT 1 FROM votes WHERE election_id = $1 LIMIT 1", [e.id])).rows.length > 0;
}

/** Lock the election, then read the candidate: the order every status write and delete uses. */
async function lockedCandidate(tx: Tx, electionId: number, candidateId: number): Promise<{ opened: boolean; candidate: CandidateRow }> {
  const election = await lockElectionForUpdate(tx, electionId);
  if (!election) throw new CandidateNotFoundError();
  const candidate = (
    await tx.query<CandidateRow>(`SELECT ${COLUMNS} FROM candidates WHERE election_id = $1 AND id = $2 AND deleted_at IS NULL`, [electionId, candidateId])
  ).rows[0];
  if (!candidate) throw new CandidateNotFoundError();
  return { opened: await votingHasOpened(tx, election), candidate };
}

/**
 * Results count APPROVED (Go: stats_pgx.go); PUBLISHED is shown and voted on the same way. After voting opened
 * an APPROVED candidate stays APPROVED, and a PUBLISHED one may only become APPROVED.
 */
export function leavesCounted(from: string, to: string): boolean {
  if (from === to) return false;
  if (from === "APPROVED") return true;
  return from === "PUBLISHED" && to !== "APPROVED";
}

async function setFields(tx: Tx, electionId: number, candidateId: number, input: CandidateInput): Promise<CandidateRow> {
  const { columns, values } = assignments(input);
  const sets = [...columns.map((c, i) => `${c} = $${i + 3}`), "updated_at = now()"].join(", ");
  const c = (
    await tx.query<CandidateRow>(`UPDATE candidates SET ${sets} WHERE election_id = $1 AND id = $2 AND deleted_at IS NULL RETURNING ${COLUMNS}`, [
      electionId,
      candidateId,
      ...values,
    ])
  ).rows[0];
  if (!c) throw new CandidateNotFoundError();
  return c;
}

/** Writes only the given fields, so a concurrent publish is never overwritten by a stale status. */
export async function updateCandidate(electionId: number, candidateId: number, input: CandidateInput, actor: number): Promise<AdminCandidate> {
  try {
    const updated = await withTx(async (tx) => {
      if (input.status !== undefined) {
        const { opened, candidate } = await lockedCandidate(tx, electionId, candidateId);
        if (opened && leavesCounted(candidate.status, input.status)) throw new CandidateLockedError("status");
      }
      if (input.number !== undefined) {
        const taken = await tx.query("SELECT 1 FROM candidates WHERE election_id = $1 AND number = $2 AND id <> $3 AND deleted_at IS NULL", [
          electionId,
          input.number,
          candidateId,
        ]);
        if (taken.rows.length > 0) throw new CandidateNumberTakenError();
      }
      const c = await setFields(tx, electionId, candidateId, input);
      await audit(tx, actor, "candidate.update", c.id, { election_id: electionId, status: c.status, fields: assignments(input).columns });
      return toDetail(c);
    });
    return (await withStats(electionId, [updated]))[0];
  } catch (e) {
    return numberTaken(e);
  }
}

/** Soft delete, as Go. Refused once voting has opened. */
export async function deleteCandidate(electionId: number, candidateId: number, actor: number): Promise<void> {
  await withTx(async (tx) => {
    const { opened } = await lockedCandidate(tx, electionId, candidateId);
    if (opened) throw new CandidateLockedError("delete");
    await tx.query("UPDATE candidates SET deleted_at = now(), updated_at = now() WHERE election_id = $1 AND id = $2", [electionId, candidateId]);
    await audit(tx, actor, "candidate.delete", candidateId, { election_id: electionId });
  });
}

/** Publish writes APPROVED (Go), the status results count; always allowed. */
export async function publishCandidate(electionId: number, candidateId: number, actor: number): Promise<AdminCandidate> {
  await withTx(async (tx) => {
    await lockedCandidate(tx, electionId, candidateId);
    await setFields(tx, electionId, candidateId, { status: "APPROVED" });
    await audit(tx, actor, "candidate.publish", candidateId, { election_id: electionId, status: "APPROVED" });
  });
  return getCandidate(electionId, candidateId);
}

/** Unpublish writes PENDING (Go). Refused once voting has opened. */
export async function unpublishCandidate(electionId: number, candidateId: number, actor: number): Promise<AdminCandidate> {
  await withTx(async (tx) => {
    const { opened } = await lockedCandidate(tx, electionId, candidateId);
    if (opened) throw new CandidateLockedError("unpublish");
    await setFields(tx, electionId, candidateId, { status: "PENDING" });
    await audit(tx, actor, "candidate.unpublish", candidateId, { election_id: electionId, status: "PENDING" });
  });
  return getCandidate(electionId, candidateId);
}

// ------------------------------------------------------------------------------------------------- media

export type NewMedia = { slot: MediaSlot; fileName: string; type: MediaType; data: Uint8Array };
export type SavedMedia = { id: string; slot: MediaSlot; content_type: MediaType; size: number; path: string };

/** Lock the candidate's row by writing it, so two uploads or removals of one candidate run one after the other. */
async function touchCandidate(tx: Tx, candidateId: number): Promise<{ election_id: number }> {
  const c = (await tx.query<{ election_id: number }>("UPDATE candidates SET updated_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING election_id", [candidateId]))
    .rows[0];
  if (!c) throw new CandidateNotFoundError();
  return c;
}

async function assertCandidate(candidateId: number): Promise<void> {
  if ((await query("SELECT 1 FROM candidates WHERE id = $1 AND deleted_at IS NULL", [candidateId])).rows.length === 0) throw new CandidateNotFoundError();
}

/**
 * Store the bytes, then record them. A profile photo replaces the previous one (one per candidate) and becomes
 * the candidate's `photo_media_id` and `photo_url`.
 */
export async function saveMedia(candidateId: number, media: NewMedia, actor: number, client: StorageClient = storage()): Promise<SavedMedia> {
  await assertCandidate(candidateId);
  const id = randomUUID();
  const path = objectPath(candidateId, media.slot, media.type);
  await client.upload("media", path, media.data, media.type);
  let replaced: string[];
  try {
    replaced = await withTx(async (tx) => {
      const { election_id } = await touchCandidate(tx, candidateId);
      const old =
        media.slot === "profile"
          ? (await tx.query<{ storage_path: string }>("DELETE FROM candidate_media WHERE candidate_id = $1 AND slot = 'profile' RETURNING storage_path", [candidateId])).rows
          : [];
      await tx.query(
        `INSERT INTO candidate_media (id, candidate_id, slot, file_name, content_type, size_bytes, storage_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, candidateId, media.slot, media.fileName, media.type, media.data.byteLength, path],
      );
      if (media.slot === "profile") {
        await tx.query("UPDATE candidates SET photo_media_id = $2, photo_url = $3 WHERE id = $1", [candidateId, id, client.publicUrl("media", path)]);
      }
      await audit(tx, actor, "candidate.media.upload", candidateId, { election_id, slot: media.slot, media_id: id });
      return old.map((r) => r.storage_path);
    });
  } catch (e) {
    await removeQuietly([path], client);
    throw e;
  }
  await removeQuietly(replaced, client);
  return { id, slot: media.slot, content_type: media.type, size: media.data.byteLength, path };
}

export type MediaFile = { body: ArrayBuffer; contentType: string };

async function readObject(row: { storage_path: string; content_type: string } | undefined, client: StorageClient): Promise<MediaFile> {
  if (!row) throw new CandidateMediaNotFoundError();
  try {
    const obj = await client.download("media", row.storage_path);
    if (obj) return { body: obj.body, contentType: row.content_type };
  } catch (e) {
    if (!(e instanceof StorageError && (e.status === 400 || e.status === 404))) throw e;
  }
  throw new CandidateMediaNotFoundError();
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function getMediaFile(candidateId: number, mediaId: string, client: StorageClient = storage()): Promise<MediaFile> {
  if (!UUID.test(mediaId)) throw new CandidateMediaNotFoundError();
  const row = (
    await query<{ storage_path: string; content_type: string }>("SELECT storage_path, content_type FROM candidate_media WHERE candidate_id = $1 AND id = $2", [
      candidateId,
      mediaId,
    ])
  ).rows[0];
  return readObject(row, client);
}

/** The profile photo of any candidate, published or not (admin only). */
export async function getProfileFile(candidateId: number, client: StorageClient = storage()): Promise<MediaFile> {
  await assertCandidate(candidateId);
  const row = (
    await query<{ storage_path: string; content_type: string }>("SELECT storage_path, content_type FROM candidate_media WHERE candidate_id = $1 AND slot = 'profile'", [
      candidateId,
    ])
  ).rows[0];
  return readObject(row, client);
}

/** Delete one media file (by id, or the profile photo), with its object. */
export async function deleteMedia(candidateId: number, which: { id: string } | "profile", actor: number, client: StorageClient = storage()): Promise<void> {
  if (which !== "profile" && !UUID.test(which.id)) throw new CandidateMediaNotFoundError();
  const path = await withTx(async (tx) => {
    const { election_id } = await touchCandidate(tx, candidateId);
    const gone = (
      await tx.query<{ id: string; slot: string; storage_path: string }>(
        `DELETE FROM candidate_media WHERE candidate_id = $1 AND ${which === "profile" ? "slot = 'profile'" : "id = $2"}
         RETURNING id::text AS id, slot, storage_path`,
        which === "profile" ? [candidateId] : [candidateId, which.id],
      )
    ).rows[0];
    if (!gone) throw new CandidateMediaNotFoundError();
    // The foreign key already cleared photo_media_id; the public URL of the removed photo goes with it.
    if (gone.slot === "profile") await tx.query("UPDATE candidates SET photo_url = '' WHERE id = $1", [candidateId]);
    await audit(tx, actor, "candidate.media.delete", candidateId, { election_id, slot: gone.slot, media_id: gone.id });
    return gone.storage_path;
  });
  await removeQuietly([path], client);
}
