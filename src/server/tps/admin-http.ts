import "server-only";
import { badRequest, unprocessable } from "../http/errors";
import { bool, int, str, type Body } from "../election/admin-http";
import { parsePositiveId } from "../params";
import type { Operator, StationInput } from "./admin";

/** Request decoding and response shapes of the admin station handlers, with Go's codes and messages. */
export function tpsIdParam(v: string | string[] | undefined, message = "tpsID tidak valid."): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest("VALIDATION_ERROR", message);
  return id;
}

export function userIdParam(v: string | string[] | undefined): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest("VALIDATION_ERROR", "userID tidak valid.");
  return id;
}

/** Go's parseElectionTPS of the election-scoped paths. */
export function electionTpsParams(params: { electionID: string; tpsID: string }): { electionId: number; tpsId: number } {
  const electionId = parsePositiveId(params.electionID);
  const tpsId = parsePositiveId(params.tpsID);
  if (electionId === null || tpsId === null) throw badRequest("INVALID_REQUEST", "Invalid election_id atau tps_id");
  return { electionId, tpsId };
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

export function stationInput(body: Body): StationInput {
  const out: StationInput = {};
  for (const k of ["code", "name", "location", "open_time", "close_time", "pic_name", "pic_phone", "notes"] as const) {
    const v = str(body, k);
    if (v !== null) out[k] = v;
  }
  const capacity = int(body, "capacity");
  if (capacity !== null) {
    if (capacity < 0 || capacity > 2_147_483_647) throw unprocessable("VALIDATION_ERROR", "capacity tidak valid.");
    out.capacity = capacity;
  }
  const active = bool(body, "is_active");
  if (active !== null) out.is_active = active;
  for (const t of [out.open_time, out.close_time]) {
    if (t !== undefined && !TIME.test(t)) throw unprocessable("INVALID_TIME_FORMAT", "Format waktu tidak valid");
  }
  // "|" separates the fields of the station QR payload.
  if (out.code?.includes("|")) throw unprocessable("VALIDATION_ERROR", "code tidak boleh mengandung karakter |.");
  return out;
}

export function operatorInput(body: Body) {
  const username = (str(body, "username") ?? "").trim();
  const password = (str(body, "password") ?? "").trim();
  if (!username || !password) throw unprocessable("VALIDATION_ERROR", "username dan password wajib diisi.");
  if (Buffer.byteLength(password, "utf8") > 1024) throw unprocessable("VALIDATION_ERROR", "password terlalu panjang.");
  return { username, password, name: str(body, "name") ?? "", email: str(body, "email") ?? "" };
}

/** The election-scoped operator paths answer with Go's untagged struct (PascalCase keys). */
export const toOperatorInfo = (o: Operator, tpsId: number) => ({ ID: o.user_id, Username: o.username, Name: o.name, TPSID: tpsId, Email: o.email });
