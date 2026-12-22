import "server-only";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query, sqlState, withTx } from "../db";
import { badRequest, conflict, notFound } from "../http/errors";
import { tpsNotFound } from "./admin";

/**
 * The station QR (docs/tps-flow.md section 4): `PEMIRA|S1|<tps_code>|<secret>`, secret = 16 random bytes as
 * base32 (26 characters). One active row per station; rotation deactivates the old row and inserts the new one
 * in one transaction, so the old poster is refused from that commit on. Only `printStationQr` returns the secret.
 */
const PREFIX = "PEMIRA|S1|";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

export const newStationSecret = () => base32(randomBytes(16));

export type StationQrMetadata = {
  tps_id: number;
  code: string;
  name: string;
  active_qr?: { id: number; created_at: Date; is_active: boolean; token_hint: string };
};

type QrRow = { id: number; code: string; name: string; qr_id: number | null; secret: string | null; created_at: Date | null };

async function stationWithQr(tpsId: number): Promise<QrRow> {
  const row = (
    await query<QrRow>(
      `SELECT t.id, t.code, t.name, q.id AS qr_id, q.secret, q.created_at
         FROM tps t LEFT JOIN tps_qr q ON q.tps_id = t.id AND q.is_active
        WHERE t.id = $1`,
      [tpsId],
    )
  ).rows[0];
  if (!row) throw tpsNotFound();
  return row;
}

export async function getStationQr(tpsId: number): Promise<StationQrMetadata> {
  const r = await stationWithQr(tpsId);
  return {
    tps_id: r.id,
    code: r.code,
    name: r.name,
    ...(r.qr_id !== null && { active_qr: { id: r.qr_id, created_at: r.created_at!, is_active: true, token_hint: r.secret!.slice(-4) } }),
  };
}

export async function rotateStationQr(tpsId: number, actorAccountId: number, requestId: string): Promise<StationQrMetadata> {
  try {
    await withTx(async (tx) => {
      // The station row is written first, so two rotations of one station run one after the other.
      const t = await tx.query("UPDATE tps SET updated_at = $2 WHERE id = $1 RETURNING id", [tpsId, now()]);
      if (t.rows.length === 0) throw tpsNotFound();
      await tx.query("UPDATE tps_qr SET is_active = false, rotated_at = $2 WHERE tps_id = $1 AND is_active", [tpsId, now()]);
      await tx.query("INSERT INTO tps_qr (tps_id, secret, is_active, created_at) VALUES ($1, $2, true, $3)", [tpsId, newStationSecret(), now()]);
      await writeAudit(tx, { actorAccountId, action: "tps.qr.rotate", entityType: "tps", entityId: tpsId, requestId });
    });
  } catch (e) {
    if (sqlState(e) === "23505") throw conflict("QR_ROTATION_CONFLICT", "QR sedang diganti, coba lagi.");
    throw e;
  }
  return getStationQr(tpsId);
}

export async function printStationQr(tpsId: number, actorAccountId: number, requestId: string) {
  const r = await stationWithQr(tpsId);
  if (r.secret === null) throw notFound("QR_NOT_FOUND", "TPS belum memiliki QR aktif.");
  await writeAudit(null, { actorAccountId, action: "tps.qr.print", entityType: "tps", entityId: tpsId, requestId });
  return { tps_id: r.id, code: r.code, name: r.name, qr_payload: `${PREFIX}${r.code}|${r.secret}` };
}

export type StationQrMatch = { qr_id: number; tps_id: number; election_id: number };

const invalid = () => badRequest("QR_INVALID", "Payload QR tidak valid.");

/**
 * The station a scanned payload names (used by the voter's scan, step 31). The secret is compared in constant
 * time with the secrets of the stations carrying that code.
 * 400 QR_WRONG_KIND (a voter QR), QR_INVALID (anything unknown), QR_REVOKED (a rotated-away secret).
 */
export async function resolveStationQr(payload: string): Promise<StationQrMatch> {
  if (payload.startsWith("PEMIRA|V1|")) throw badRequest("QR_WRONG_KIND", "Ini QR pemilih, bukan QR TPS.");
  if (!payload.startsWith(PREFIX)) throw invalid();
  const rest = payload.slice(PREFIX.length);
  const sep = rest.lastIndexOf("|");
  if (sep < 1) throw invalid();
  const code = rest.slice(0, sep);
  const secret = Buffer.from(rest.slice(sep + 1));
  // Codes are unique per election only, so every row of that code is compared.
  const { rows } = await query<{ qr_id: number; tps_id: number; election_id: number; secret: string; is_active: boolean }>(
    `SELECT q.id AS qr_id, q.tps_id, t.election_id, q.secret, q.is_active
       FROM tps t JOIN tps_qr q ON q.tps_id = t.id WHERE t.code = $1`,
    [code],
  );
  const hit = rows.find((r) => {
    const stored = Buffer.from(r.secret);
    return stored.length === secret.length && timingSafeEqual(stored, secret);
  });
  if (!hit) throw invalid();
  if (!hit.is_active) throw badRequest("QR_REVOKED", "QR sudah tidak berlaku.");
  return { qr_id: hit.qr_id, tps_id: hit.tps_id, election_id: hit.election_id };
}
