import "server-only";
import { randomBytes } from "node:crypto";
import { storage, type StorageClient } from "../storage";

/**
 * Candidate media types and storage naming (port of pemira-api/internal/candidate/media.go and the upload checks
 * of admin_http_handler.go). Every file lives in the media bucket (plan C6); the database holds the path.
 */
export const MEDIA_SLOTS = ["profile", "poster", "photo_extra", "pdf_program", "pdf_visimisi"] as const;
export type MediaSlot = (typeof MEDIA_SLOTS)[number];

/** Go's `ParseCandidateMediaSlot` (case-insensitive); null when unknown. */
export function parseSlot(raw: string): MediaSlot | null {
  const v = raw.toLowerCase();
  return (MEDIA_SLOTS as readonly string[]).includes(v) ? (v as MediaSlot) : null;
}

/** Go's cap, the media bucket's own limit too (db/storage/buckets.json). */
export const MAX_MEDIA_BYTES = 3 * 1024 * 1024;

export type MediaType = "image/png" | "image/jpeg" | "application/pdf";
const EXTENSION: Record<MediaType, string> = { "image/png": ".png", "image/jpeg": ".jpg", "application/pdf": ".pdf" };

const startsWith = (data: Uint8Array, magic: readonly number[]) => data.length >= magic.length && magic.every((b, i) => data[i] === b);

/** The type by content, never by the name or the type the client declared (Go: mimetype.Detect). */
export function detectType(data: Uint8Array): MediaType | null {
  if (startsWith(data, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(data, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(data, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  return null;
}

const isPdfSlot = (slot: MediaSlot) => slot === "pdf_program" || slot === "pdf_visimisi";

export const allowedInSlot = (slot: MediaSlot, type: MediaType | null): type is MediaType =>
  type !== null && (type === "application/pdf") === isPdfSlot(slot);

export function invalidTypeMessage(slot: MediaSlot): string {
  if (slot === "profile") return "Foto profil harus berupa PNG atau JPEG.";
  return isPdfSlot(slot) ? "File harus berupa PDF." : "File harus berupa PNG atau JPEG.";
}

/** A fresh object path; the random part keeps a replacement from ever overwriting (or removing) another upload. */
export function objectPath(candidateId: number, slot: MediaSlot, type: MediaType): string {
  return `candidates/${candidateId}/${slot}_${randomBytes(5).toString("hex")}${EXTENSION[type]}`;
}

/**
 * Remove objects whose rows are gone. Best effort: the database is already right, a leftover object is only
 * wasted space, and failing the request now would tell the admin the change did not happen.
 */
export async function removeQuietly(paths: string[], client: StorageClient = storage()): Promise<void> {
  try {
    await client.remove("media", paths);
  } catch (e) {
    console.warn(`[candidate-media] could not remove ${paths.join(", ")}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
