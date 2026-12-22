import "server-only";
import { randomUUID } from "node:crypto";
import { query } from "../db";
import { ApiError, badRequest, conflict, forbidden, unprocessable } from "../http/errors";
import { storage, type StorageClient } from "../storage";

/**
 * The voter's signature after an online vote (port of pemira-api/internal/voting/service.go SubmitDigitalSignature).
 * A PNG of at most 50 KB in the private signature bucket, under a random name; `voter_status` keeps the path.
 * No API answer carries the path: admins read the image through the app (src/server/roll, step 26), nobody else can.
 * (Plan C7, defect 6: Go stored a public URL that a voter id was enough to guess).
 */
export const MAX_SIGNATURE_BYTES = 50 * 1024;
/** Room for the image in base64 and the JSON around it. */
export const MAX_SIGNATURE_BODY_BYTES = 4 * MAX_SIGNATURE_BYTES + 16 * 1024;
/** The sheets of step 26 decode these images, so a small file may not unpack to a huge one. */
const MAX_SIDE = 4096;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const invalid = () => unprocessable("VALIDATION_ERROR", "Tanda tangan harus berupa gambar PNG.");

/** The PNG bytes of a base64 string or a `data:image/png;base64,` URL. */
export function decodeSignature(raw: string): Buffer {
  const base64 = raw.trim().replace(/^data:image\/png;base64,/i, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw invalid();
  const png = Buffer.from(base64, "base64");
  if (png.length > MAX_SIGNATURE_BYTES) throw new ApiError(413, "SIGNATURE_TOO_LARGE", "Ukuran tanda tangan melebihi 50 KB.");
  if (png.length < 33 || !png.subarray(0, 8).equals(PNG_MAGIC) || png.toString("latin1", 12, 16) !== "IHDR") throw invalid();
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  if (width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) throw invalid();
  return png;
}

const alreadySigned = () => conflict("SIGNATURE_EXISTS", "Tanda tangan digital sudah ada.");

export async function saveSignature(electionId: number, voterId: number, png: Buffer, client: StorageClient = storage()): Promise<void> {
  const vs = (
    await query<{ has_voted: boolean; method: string | null; signed: boolean }>(
      `SELECT has_voted, voting_method::text AS method, digital_signature_path IS NOT NULL AS signed
         FROM voter_status WHERE election_id = $1 AND voter_id = $2`,
      [electionId, voterId],
    )
  ).rows[0];
  if (!vs) throw forbidden("VOTER_NOT_ELIGIBLE", "Anda tidak terdaftar sebagai pemilih pada pemilu ini.");
  if (!vs.has_voted) throw badRequest("VOTE_REQUIRED", "Anda harus melakukan pemilihan terlebih dahulu.");
  if (vs.method !== "ONLINE") throw badRequest("CHANNEL_NOT_ALLOWED", "Metode voting ini tidak diizinkan untuk pemilu ini.");
  if (vs.signed) throw alreadySigned();

  // No transaction is open during the upload. The UPDATE decides between two uploads; the loser's object goes.
  const path = `${electionId}/${randomUUID()}.png`;
  await client.upload("signatures", path, png, "image/png");
  let stored = false;
  try {
    const r = await query(
      `UPDATE voter_status SET digital_signature_path = $3
        WHERE election_id = $1 AND voter_id = $2 AND has_voted AND digital_signature_path IS NULL`,
      [electionId, voterId, path],
    );
    stored = r.rowCount === 1;
  } finally {
    if (!stored) {
      await client.remove("signatures", [path]).catch((e: unknown) => console.warn(`[signature] unused object not removed: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  if (!stored) throw alreadySigned();
}
