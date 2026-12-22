import "server-only";
import { CHECKIN_LIMIT_PER_IP, CHECKIN_LIMIT_PER_VOTER, CHECKIN_PAGE_DEFAULT, CHECKIN_PAGE_MAX, REJECTION_REASON_MAX } from "@/config/tps";
import { requireAuth, type Principal } from "../auth/require-auth";
import { clientIp, increment, windowOf } from "../auth/throttle";
import { now } from "../clock";
import { str, type Body } from "../election/admin-http";
import { badRequest, forbidden, tooManyRequests, unprocessable } from "../http/errors";
import { parsePositiveId } from "../params";
import type { Actor } from "./admin";
import { electionTpsParams } from "./admin-http";
import { checkinNotFound } from "./checkin";
import { isCheckinFilter, type CheckinFilter } from "./panel";

/** Access, throttling and request decoding of the check-in handlers (docs/tps-flow.md section 5). */
export type StationParams = { electionID: string; tpsID: string };
export type CheckinParams = StationParams & { checkinID: string };

/** A panel role; an operator only at the station the account is assigned to, checked before the station is looked up. */
export async function requirePanel(req: Request, params: StationParams, requestId: string): Promise<{ me: Principal; actor: Actor; electionId: number; tpsId: number }> {
  const me = await requireAuth(req, "tpsOperator");
  const ids = electionTpsParams(params);
  if (me.role === "TPS_OPERATOR" && me.tpsId !== ids.tpsId) throw forbidden("TPS_ACCESS_DENIED", "Anda tidak bertugas di TPS ini.");
  return { me, actor: { accountId: me.accountId, requestId }, ...ids };
}

export function checkinIdParam(v: string): number {
  const id = parsePositiveId(v);
  if (id === null) throw checkinNotFound();
  return id;
}

/**
 * One check-in attempt, counted before any code is verified: per voter, then per address. `voter` is whom the request
 * claims to be about; an operator's attempts are counted apart, so they cannot use up the voter's own.
 */
export async function takeCheckinAttempt(req: Request, voter: string | null): Promise<void> {
  const at = now();
  const w = windowOf(at, 60);
  if (voter !== null && (await increment("tps_checkin.voter", voter, w.start, at)) > CHECKIN_LIMIT_PER_VOTER) throw tooManyRequests(w.retryAfterSeconds, "RATE_LIMITED");
  if ((await increment("tps_checkin.ip", clientIp(req), w.start, at)) > CHECKIN_LIMIT_PER_IP) throw tooManyRequests(w.retryAfterSeconds, "RATE_LIMITED");
}

/** The voter id a voter QR claims, before it is verified. */
export const claimedVoter = (payload: string): string | null => /^PEMIRA\|V1\|\d{1,15}\|(\d{1,15})\|/.exec(payload)?.[1] ?? null;

const CONTROL = /[\u0000-\u001f\u007f]/;

export function qrPayload(body: Body): string {
  const v = str(body, "qr_payload")?.trim();
  if (!v) throw unprocessable("VALIDATION_ERROR", "qr_payload wajib diisi.");
  if (v.length > 512 || CONTROL.test(v)) throw badRequest("QR_INVALID", "Kode QR tidak dikenali.");
  return v;
}

export function nimField(body: Body): string {
  const v = str(body, "nim")?.trim();
  if (!v || v.length > 64 || CONTROL.test(v)) throw unprocessable("VALIDATION_ERROR", "nim wajib diisi.");
  return v;
}

export function reasonField(body: Body): string {
  const v = str(body, "reason")?.trim();
  if (!v || [...v].length > REJECTION_REASON_MAX || v.includes("\u0000")) throw unprocessable("VALIDATION_ERROR", `reason wajib diisi, paling banyak ${REJECTION_REASON_MAX} karakter.`);
  return v;
}

export function listQuery(url: URL): { filter: CheckinFilter; limit: number; before: number | null } {
  const invalid = (field: string) => badRequest("VALIDATION_ERROR", `${field} tidak valid.`);
  const filter = url.searchParams.get("status") ?? "ALL";
  if (!isCheckinFilter(filter)) throw invalid("status");
  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit === null ? CHECKIN_PAGE_DEFAULT : parsePositiveId(rawLimit);
  if (limit === null || limit > CHECKIN_PAGE_MAX) throw invalid("limit");
  const rawBefore = url.searchParams.get("before");
  const before = rawBefore === null ? null : parsePositiveId(rawBefore);
  if (rawBefore !== null && before === null) throw invalid("before");
  return { filter, limit, before };
}
