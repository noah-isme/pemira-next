import "server-only";
import { randomUUID } from "node:crypto";
import { now } from "../clock";
import { query, withTx } from "../db";
import { badRequest, notFound, unprocessable } from "../http/errors";
import { storage } from "../storage";
import { electionMissing } from "./admin";

/**
 * Election logos (port of pemira-api/internal/election/branding.go and the branding methods of the admin
 * repository). The bytes live in the branding bucket only (C6); `branding_files.storage_path` holds the object
 * path. Go cannot store a logo on its own schema (BIW-3).
 */
export type Slot = "primary" | "secondary";

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
/** Go's `ParseMultipartForm` budget: the logo plus the form around it. */
export const MAX_FORM_BYTES = MAX_LOGO_BYTES + 512 * 1024;

export function parseSlot(raw: string | string[] | undefined): Slot {
  const v = typeof raw === "string" ? raw.toLowerCase() : "";
  if (v !== "primary" && v !== "secondary") throw badRequest("VALIDATION_ERROR", "slot harus primary atau secondary.");
  return v;
}

const COLUMN: Record<Slot, "primary_logo_id" | "secondary_logo_id"> = { primary: "primary_logo_id", secondary: "secondary_logo_id" };

export const tooLarge = () => unprocessable("FILE_TOO_LARGE", "Ukuran logo maksimal 2MB.");

/** PNG or JPEG by content, never by the declared type or name. */
export function sniffLogo(data: Uint8Array): { type: "image/png" | "image/jpeg"; ext: "png" | "jpg" } {
  const starts = (sig: number[]) => sig.every((b, i) => data[i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { type: "image/png", ext: "png" };
  if (starts([0xff, 0xd8, 0xff])) return { type: "image/jpeg", ext: "jpg" };
  throw unprocessable("INVALID_FILE_TYPE", "Logo harus berupa PNG atau JPEG.");
}

async function assertElection(electionId: number) {
  if (!(await query("SELECT 1 FROM elections WHERE id = $1", [electionId])).rowCount) throw electionMissing();
}

type BrandingRow = {
  primary_logo_id: string | null;
  secondary_logo_id: string | null;
  updated_at: Date;
  updated_by_admin_id: number | null;
  username: string | null;
};

/** As Go, a read creates the (empty) settings row of the election. */
export async function getBranding(electionId: number) {
  await assertElection(electionId);
  await query("INSERT INTO branding_settings (election_id) VALUES ($1) ON CONFLICT (election_id) DO NOTHING", [electionId]);
  const r = (
    await query<BrandingRow>(
      `SELECT b.primary_logo_id, b.secondary_logo_id, b.updated_at, b.updated_by_admin_id, a.username
         FROM branding_settings b LEFT JOIN user_accounts a ON a.id = b.updated_by_admin_id WHERE b.election_id = $1`,
      [electionId],
    )
  ).rows[0];
  return {
    primary_logo_id: r.primary_logo_id,
    secondary_logo_id: r.secondary_logo_id,
    updated_at: r.updated_at,
    ...(r.updated_by_admin_id !== null && r.username !== null ? { updated_by: { id: r.updated_by_admin_id, username: r.username } } : {}),
  };
}

export async function logoUrl(electionId: number, slot: Slot): Promise<string> {
  await assertElection(electionId);
  const r = (
    await query<{ storage_path: string }>(
      `SELECT f.storage_path FROM branding_settings b JOIN branding_files f ON f.id = b.${COLUMN[slot]} WHERE b.election_id = $1`,
      [electionId],
    )
  ).rows[0];
  if (!r) throw notFound("BRANDING_LOGO_NOT_FOUND", "Logo belum diunggah.");
  return storage().publicUrl("branding", r.storage_path);
}

/**
 * The upsert takes the settings row's lock for the rest of the transaction and returns the current ids, so two
 * changes of one election's logos are serialised.
 */
const CLAIM = `INSERT INTO branding_settings (election_id, updated_by_admin_id, updated_at) VALUES ($1, $2, $3)
  ON CONFLICT (election_id) DO UPDATE SET updated_by_admin_id = $2, updated_at = $3
  RETURNING primary_logo_id, secondary_logo_id`;
type Ids = { primary_logo_id: string | null; secondary_logo_id: string | null };

/** Objects no row refers to any more. A failure leaves an orphaned object, never a broken logo. */
async function removeObject(path: string | undefined) {
  if (!path) return;
  try {
    await storage().remove("branding", [path]);
  } catch (e) {
    console.warn(`[branding] could not remove ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function saveLogo(electionId: number, slot: Slot, data: Uint8Array, adminId: number) {
  const { type, ext } = sniffLogo(data);
  await assertElection(electionId);
  const id = randomUUID();
  const path = `${electionId}/${slot}/${id}.${ext}`;
  await storage().upload("branding", path, data, type);
  let old: string | undefined;
  try {
    old = await withTx(async (tx) => {
      const current = (await tx.query<Ids>(CLAIM, [electionId, adminId, now()])).rows[0];
      await tx.query(
        `INSERT INTO branding_files (id, election_id, slot, content_type, size_bytes, storage_path, created_by_admin_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, electionId, slot, type, data.byteLength, path, adminId],
      );
      await tx.query(`UPDATE branding_settings SET ${COLUMN[slot]} = $1 WHERE election_id = $2`, [id, electionId]);
      const previous = current[COLUMN[slot]];
      if (!previous) return undefined;
      return (await tx.query<{ storage_path: string }>("DELETE FROM branding_files WHERE id = $1 RETURNING storage_path", [previous])).rows[0]?.storage_path;
    });
  } catch (e) {
    await removeObject(path);
    throw e;
  }
  await removeObject(old);
  return { id, content_type: type, size: data.byteLength };
}

export async function deleteLogo(electionId: number, slot: Slot, adminId: number) {
  await assertElection(electionId);
  const old = await withTx(async (tx) => {
    const current = (await tx.query<Ids>(CLAIM, [electionId, adminId, now()])).rows[0];
    const previous = current[COLUMN[slot]];
    if (!previous) return undefined;
    // ON DELETE SET NULL clears the slot.
    return (await tx.query<{ storage_path: string }>("DELETE FROM branding_files WHERE id = $1 RETURNING storage_path", [previous])).rows[0]?.storage_path;
  });
  await removeObject(old);
  return getBranding(electionId);
}
