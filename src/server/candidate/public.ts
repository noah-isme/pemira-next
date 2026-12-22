import "server-only";
import { query } from "../db";
import { storage, StorageError, type StorageClient } from "../storage";

/**
 * Public candidate reads (port of pemira-api/internal/candidate/http_handler.go ListPublic, DetailPublic,
 * GetPublicProfileMedia and their service and repository code).
 *
 * Secrecy (plan "Vote secrecy", DEV-C1/C2): no per-candidate number is ever part of these responses. Go
 * embeds `stats` (total votes and percentage per candidate) in every item; here the field does not exist.
 * After sealing, the public reads them at `GET /elections/{id}/results`, never in these profile reads. No `qr_code` either (C5: no printed ballot QR).
 */
export const PUBLIC_STATUSES = ["APPROVED", "PUBLISHED"] as const;

export type CandidateRow = {
  id: number;
  election_id: number;
  number: number;
  name: string;
  photo_url: string | null;
  photo_media_id: string | null;
  short_bio: string | null;
  long_bio: string | null;
  tagline: string | null;
  faculty_name: string | null;
  study_program_name: string | null;
  cohort_year: number | null;
  vision: string | null;
  missions: unknown;
  main_programs: unknown;
  media: unknown;
  social_links: unknown;
  status: string;
};

export const COLUMNS = `id, election_id, number, name, photo_url, photo_media_id::text AS photo_media_id, short_bio, long_bio,
  tagline, faculty_name, study_program_name, cohort_year, vision, missions, main_programs, media, social_links,
  status::text AS status`;

export type PublicCandidateListItem = {
  id: number;
  election_id: number;
  number: number;
  name: string;
  photo_url: string;
  photo_media_id?: string;
  short_bio: string;
  tagline: string;
  faculty_name: string;
  study_program_name: string;
  status: string;
};

export type MainProgram = { title: string; description: string; category: string };
export type SocialLink = { platform: string; url: string };
export type CandidateMediaLinks = { video_url?: string; gallery_photos?: string[]; document_manifesto_url?: string };

export type PublicCandidateDetail = {
  id: number;
  election_id: number;
  number: number;
  name: string;
  photo_url: string;
  photo_media_id?: string;
  short_bio: string;
  long_bio: string;
  tagline: string;
  faculty_name: string;
  study_program_name: string;
  cohort_year?: number;
  vision: string;
  missions: string[] | null;
  main_programs: MainProgram[] | null;
  media: CandidateMediaLinks;
  social_links: SocialLink[] | null;
  status: string;
};

export type Pagination = { page: number; limit: number; total_items: number; total_pages: number };

export class CandidateNotFoundError extends Error {
  constructor() {
    super("candidate not found");
    this.name = "CandidateNotFoundError";
  }
}
export class CandidateMediaNotFoundError extends Error {
  constructor() {
    super("candidate media not found");
    this.name = "CandidateMediaNotFoundError";
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// The jsonb columns are re-shaped to Go's structs: unknown keys are dropped, missing strings are "".
const missionsOf = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null);
const mainProgramsOf = (v: unknown): MainProgram[] | null =>
  Array.isArray(v) ? v.map((x) => ({ title: str(obj(x).title), description: str(obj(x).description), category: str(obj(x).category) })) : null;
const socialLinksOf = (v: unknown): SocialLink[] | null => (Array.isArray(v) ? v.map((x) => ({ platform: str(obj(x).platform), url: str(obj(x).url) })) : null);
function mediaOf(v: unknown): CandidateMediaLinks {
  const m = obj(v);
  const gallery = Array.isArray(m.gallery_photos) ? m.gallery_photos.filter((x): x is string => typeof x === "string") : [];
  return {
    ...(typeof m.video_url === "string" ? { video_url: m.video_url } : {}),
    ...(gallery.length > 0 ? { gallery_photos: gallery } : {}),
    ...(typeof m.document_manifesto_url === "string" ? { document_manifesto_url: m.document_manifesto_url } : {}),
  };
}

function listItem(c: CandidateRow): PublicCandidateListItem {
  return {
    id: c.id,
    election_id: c.election_id,
    number: c.number,
    name: c.name,
    photo_url: c.photo_url ?? "",
    ...(c.photo_media_id ? { photo_media_id: c.photo_media_id } : {}),
    short_bio: c.short_bio ?? "",
    tagline: c.tagline ?? "",
    faculty_name: c.faculty_name ?? "",
    study_program_name: c.study_program_name ?? "",
    status: c.status,
  };
}

/**
 * Published (and legacy APPROVED) candidates of an election, by ballot number, paginated as Go does. An
 * unknown election gives an empty page, as in Go. `search` matches name or tagline (ILIKE, unescaped as Go).
 */
export async function listPublicCandidates(
  electionId: number,
  opts: { search?: string; page: number; limit: number },
): Promise<{ items: PublicCandidateListItem[]; pagination: Pagination }> {
  const params: unknown[] = [electionId, PUBLIC_STATUSES];
  let where = "election_id = $1 AND deleted_at IS NULL AND status::text = ANY($2::text[])";
  if (opts.search) {
    params.push(`%${opts.search}%`);
    where += ` AND (name ILIKE $3 OR tagline ILIKE $3)`;
  }
  const offset = (BigInt(opts.page) - BigInt(1)) * BigInt(opts.limit);
  // One statement, so the total and the page are from one moment: the ballot is refused when they differ, and the CDN
  // keeps the answer. A page without candidates is one row, the total next to nulls.
  const rows = (
    await query<(CandidateRow | { id: null }) & { total: number }>(
      `WITH matching AS (SELECT ${COLUMNS} FROM candidates WHERE ${where})
       SELECT t.total, p.* FROM (SELECT count(*) AS total FROM matching) t
         LEFT JOIN (SELECT * FROM matching ORDER BY number ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}) p ON true
        ORDER BY p.number ASC`,
      [...params, opts.limit, offset.toString()],
    )
  ).rows;
  const total = rows[0].total;
  return {
    items: rows.filter((r): r is CandidateRow & { total: number } => r.id !== null).map(listItem),
    pagination: { page: opts.page, limit: opts.limit, total_items: total, total_pages: Math.ceil(total / opts.limit) },
  };
}

async function publicCandidateRow(electionId: number, candidateId: number): Promise<CandidateRow> {
  const c = (await query<CandidateRow>(`SELECT ${COLUMNS} FROM candidates WHERE election_id = $1 AND id = $2 AND deleted_at IS NULL`, [electionId, candidateId])).rows[0];
  // A candidate that is not published answers exactly like a missing one (Go: same 404).
  if (!c || !(PUBLIC_STATUSES as readonly string[]).includes(c.status)) throw new CandidateNotFoundError();
  return c;
}

/** One candidate row in Go's detail shape (shared with the admin reads, ./admin.ts). Never any vote number. */
export function toDetail(c: CandidateRow): PublicCandidateDetail {
  return {
    id: c.id,
    election_id: c.election_id,
    number: c.number,
    name: c.name,
    photo_url: c.photo_url ?? "",
    ...(c.photo_media_id ? { photo_media_id: c.photo_media_id } : {}),
    short_bio: c.short_bio ?? "",
    long_bio: c.long_bio ?? "",
    tagline: c.tagline ?? "",
    faculty_name: c.faculty_name ?? "",
    study_program_name: c.study_program_name ?? "",
    ...(c.cohort_year !== null ? { cohort_year: c.cohort_year } : {}),
    vision: c.vision ?? "",
    missions: missionsOf(c.missions),
    main_programs: mainProgramsOf(c.main_programs),
    media: mediaOf(c.media),
    social_links: socialLinksOf(c.social_links),
    status: c.status,
  };
}

export async function getPublicCandidate(electionId: number, candidateId: number): Promise<PublicCandidateDetail> {
  return toDetail(await publicCandidateRow(electionId, candidateId));
}

/** Image types the photo proxy serves; anything else stored in the profile slot is not served. */
export const PHOTO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type CandidatePhoto = { body: ArrayBuffer; contentType: string };

/**
 * The profile photo of a public candidate, read from the media bucket by its `candidate_media.storage_path`
 * (C6). Go fetched `candidates.photo_url`, any URL, from the server (a request forgery vector) and served the
 * photo of any candidate, published or not; here only a published candidate's own stored object is served.
 */
export async function getPublicCandidatePhoto(electionId: number, candidateId: number, client: StorageClient = storage()): Promise<CandidatePhoto> {
  const c = await publicCandidateRow(electionId, candidateId);
  const m = (
    await query<{ storage_path: string; content_type: string }>(
      `SELECT storage_path, content_type FROM candidate_media
        WHERE candidate_id = $1 AND slot = 'profile'
        ORDER BY (id::text = $2::text) DESC, created_at DESC LIMIT 1`,
      [c.id, c.photo_media_id],
    )
  ).rows[0];
  if (!m || !(PHOTO_TYPES as readonly string[]).includes(m.content_type)) throw new CandidateMediaNotFoundError();
  let obj: Awaited<ReturnType<StorageClient["download"]>>;
  try {
    obj = await client.download("media", m.storage_path);
  } catch (e) {
    if (e instanceof StorageError && (e.status === 400 || e.status === 404)) throw new CandidateMediaNotFoundError();
    throw e;
  }
  if (!obj) throw new CandidateMediaNotFoundError();
  return { body: obj.body, contentType: m.content_type };
}
