import "server-only";
import { z } from "zod";
import { badRequest, conflict, notFound, unprocessable } from "../http";
import {
  CandidateLockedError,
  CandidateNumberTakenError,
  ElectionNotFoundError,
  isStatus,
  type CandidateInput,
  type CandidateStatus,
} from "./admin";
import { allowedInSlot, detectType, invalidTypeMessage, MAX_MEDIA_BYTES, type MediaSlot, type MediaType } from "./media";
import { CandidateMediaNotFoundError, CandidateNotFoundError } from "./public";

const LOCKED = {
  delete: "Pemungutan suara sudah dibuka: kandidat tidak dapat dihapus.",
  unpublish: "Pemungutan suara sudah dibuka: publikasi kandidat tidak dapat dibatalkan.",
  status: "Pemungutan suara sudah dibuka: status kandidat yang dihitung tidak dapat diubah.",
} as const;

/** Go's admin candidate `handleError`, plus the refusals after voting opened (409 CANDIDATE_LOCKED). */
export async function mapAdminErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ElectionNotFoundError) throw notFound("NOT_FOUND", "Pemilu tidak ditemukan.");
    if (e instanceof CandidateNotFoundError) throw notFound("NOT_FOUND", "Kandidat tidak ditemukan.");
    if (e instanceof CandidateNumberTakenError) throw conflict("CANDIDATE_NUMBER_TAKEN", "Nomor kandidat sudah digunakan di pemilu ini.");
    if (e instanceof CandidateMediaNotFoundError) throw notFound("MEDIA_NOT_FOUND", "Media kandidat tidak ditemukan.");
    if (e instanceof CandidateLockedError) throw conflict("CANDIDATE_LOCKED", LOCKED[e.action]);
    throw e;
  }
}

const statusInvalid = () => badRequest("INVALID_REQUEST", "Perubahan status kandidat tidak diizinkan.");
const invalidBody = () => badRequest("INVALID_REQUEST", "Body tidak valid.");

export function statusFilter(v: string | null): CandidateStatus | undefined {
  if (!v) return undefined;
  if (!isStatus(v)) throw statusInvalid();
  return v;
}

// Go's decoder: null leaves a field unset; a wrong type fails the whole body; unknown keys are ignored.
const text = z.string().nullish();
const int = z.number().int().min(-2147483648).max(2147483647).nullish();
const str = z.string().nullish().transform((v) => v ?? "");
const body = z.object({
  number: int,
  name: text,
  photo_url: text,
  short_bio: text,
  long_bio: text,
  tagline: text,
  faculty_name: text,
  study_program_name: text,
  cohort_year: int,
  vision: text,
  missions: z.array(z.string()).nullish(),
  main_programs: z.array(z.object({ title: str, description: str, category: str })).nullish(),
  media: z.object({ video_url: text, gallery_photos: z.array(z.string()).nullish(), document_manifesto_url: text }).nullish(),
  social_links: z.array(z.object({ platform: str, url: str })).nullish(),
  status: text,
});

export async function readCandidateBody(req: Request): Promise<CandidateInput> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw invalidBody();
  }
  const parsed = body.safeParse(raw);
  if (!parsed.success) throw invalidBody();
  const out = Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== null && v !== undefined)) as Record<string, unknown>;
  const media = parsed.data.media;
  if (media) out.media = Object.fromEntries(Object.entries(media).filter(([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)));
  return out as CandidateInput;
}

/** number and name first (422), then the status (400), as Go; "" is Go's zero status, i.e. the default. */
export function requireCreateFields(input: CandidateInput): CandidateInput & { number: number; name: string } {
  const { number, name, status, ...rest } = input;
  if (number === undefined || number <= 0 || !name) throw unprocessable("VALIDATION_ERROR", "number dan name wajib diisi.");
  if ((status as string | undefined) && !isStatus(status as string)) throw statusInvalid();
  return { ...rest, ...(status ? { status } : {}), number, name };
}

export function requireUpdateStatus(input: CandidateInput): CandidateInput {
  if (input.status !== undefined && !isStatus(input.status)) throw statusInvalid();
  return input;
}

// ------------------------------------------------------------------------------------------------ uploads

/** The file cap plus the multipart framing; far below the platform's 4.5 MB request limit. */
const MAX_FORM_BYTES = MAX_MEDIA_BYTES + 512 * 1024;
const tooLarge = () => unprocessable("FILE_TOO_LARGE", "Ukuran file maksimal 3MB.");

export async function readUploadForm(req: Request): Promise<FormData> {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_FORM_BYTES) throw tooLarge();
  try {
    return await req.formData();
  } catch {
    throw badRequest("INVALID_REQUEST", "Gagal membaca form upload.");
  }
}

/** The `file` field, size and content type checked for the slot (Go's codes and order). */
export async function readUploadFile(form: FormData, slot: MediaSlot): Promise<{ fileName: string; type: MediaType; data: Uint8Array }> {
  const file = form.get("file");
  if (!file || typeof file === "string") throw badRequest("INVALID_REQUEST", "Field file wajib diisi.");
  if (file.size > MAX_MEDIA_BYTES) throw tooLarge();
  const data = new Uint8Array(await file.arrayBuffer());
  const type = detectType(data);
  if (!allowedInSlot(slot, type)) throw unprocessable("INVALID_FILE_TYPE", invalidTypeMessage(slot));
  return { fileName: file.name, type, data };
}

export function fileResponse(file: { body: ArrayBuffer; contentType: string }): Response {
  return new Response(file.body, {
    status: 200,
    headers: { "Content-Type": file.contentType, "Content-Length": String(file.body.byteLength), "X-Content-Type-Options": "nosniff" },
  });
}
