import "server-only";
import { badRequest, forbidden, notFound } from "../http";

/** Shared pieces of the `/voters/me/*` handlers (port of pemira-api/internal/voter/profile_handler.go). */

/**
 * The voter of the signed-in account. Go's `ctxkeys.GetVoterID` falls back to the *user* id when the token has no
 * voter id, so an admin's edit lands on whichever voter shares that number; here an account without a voter is
 * refused with the 403 Go intends (register DEV-W1).
 */
export function requireVoterId(me: { voterId: number | null }, message = "Hanya voter yang dapat mengakses profil."): number {
  if (me.voterId === null) throw forbidden("FORBIDDEN", message);
  return me.voterId;
}

export const invalidJson = () => badRequest("INVALID_JSON", "Format JSON tidak valid.");
export const voterNotFound = () => notFound("VOTER_NOT_FOUND", "Voter tidak ditemukan.");

/** The request body as Go's decoder sees it: a JSON object (or `null`, which leaves every field unset). */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw invalidJson();
  }
  if (body === null) return {};
  if (typeof body !== "object" || Array.isArray(body)) throw invalidJson();
  return body as Record<string, unknown>;
}

/** An optional string field: absent and `null` are unset; any other type fails decoding, as in Go. */
export function optionalString(body: Record<string, unknown>, key: string): string | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw invalidJson();
  return v;
}

/** An optional integer field, decoded like `optionalString`. */
export function optionalInt(body: Record<string, unknown>, key: string): number | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw invalidJson();
  return v;
}
