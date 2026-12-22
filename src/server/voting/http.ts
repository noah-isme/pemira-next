import "server-only";
import { createHash } from "node:crypto";
import { ApiError, badRequest, forbidden, unprocessable } from "../http/errors";

/** Shared pieces of the `/voting/*` handlers; codes and messages are Go's (pemira-api/internal/voting/http_handler.go). */

export function requireVotingVoter(me: { voterId: number | null }): number {
  if (me.voterId === null) throw forbidden("VOTER_MAPPING_MISSING", "Akun ini belum terhubung dengan data pemilih.");
  return me.voterId;
}

const invalidBody = () => badRequest("VALIDATION_ERROR", "Body tidak valid.");
const tooLarge = () => new ApiError(413, "PAYLOAD_TOO_LARGE", "Ukuran permintaan terlalu besar.");

/** The JSON object of the request, refused above `maxBytes`. */
export async function readVotingBody(req: Request, maxBytes = 4096): Promise<Record<string, unknown>> {
  if (Number(req.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge();
  const text = await req.text();
  if (Buffer.byteLength(text) > maxBytes) throw tooLarge();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw invalidBody();
  }
  if (typeof body !== "object" || Array.isArray(body)) throw invalidBody();
  return (body ?? {}) as Record<string, unknown>;
}

/** Positive ids of the body: another type is a 400, a missing or non-positive one a 422 with `message` (as Go). */
export function requireIds<K extends string>(body: Record<string, unknown>, keys: readonly K[], message: string): Record<K, number> {
  const out = {} as Record<K, number>;
  for (const k of keys) {
    const v = body[k] ?? 0;
    if (typeof v !== "number" || !Number.isSafeInteger(v)) throw invalidBody();
    out[k] = v;
  }
  if (keys.some((k) => out[k] <= 0)) throw unprocessable("VALIDATION_ERROR", message);
  return out;
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The `Idempotency-Key` header of a cast, online or at a station: a UUID v4 made by the client, one per ballot. */
export function requireIdempotencyKey(req: Request): string {
  const key = req.headers.get("idempotency-key")?.trim().toLowerCase() ?? "";
  if (!UUID_V4.test(key)) throw badRequest("VALIDATION_ERROR", "Header Idempotency-Key (UUID v4) wajib diisi.");
  return key;
}

/** What `voter_status.cast_idempotency_key_hash` holds. Bound to the voter, so equal keys never give equal hashes. */
export const castKeyHash = (electionId: number, voterId: number, key: string): string =>
  createHash("sha256").update(`cast|${electionId}|${voterId}|${key}`).digest("hex");
