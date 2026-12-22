import "server-only";
import { ZodError } from "zod";
import { CommitConstraintError, DbUnavailableError, PoolQueryInsideTransactionError } from "../db";
import { LockOrderError } from "../lock-ledger";
import { ApiError } from "./api-error";
import { fail } from "./envelope";

export { ApiError };

/**
 * Errors a handler throws on purpose. `toErrorResponse` turns any thrown value into the Go envelope:
 * - `ApiError`                 -> its status, code, message, details
 * - `DbUnavailableError`       -> 503 SERVICE_UNAVAILABLE with `Retry-After` (pool exhausted, database down)
 * - `CommitConstraintError`    -> 409 CONSTRAINT_CONFLICT (a deferred key refused the COMMIT; nothing written)
 * - `ZodError` (body/query)    -> 422 VALIDATION_ERROR with the issues as details
 * - anything else              -> 500 INTERNAL_ERROR with Go's generic message, logged with the request id
 * A 5xx never carries the internal error text to the client.
 */
export const badRequest = (code: string, message: string, details?: unknown) => new ApiError(400, code, message, details);
export const unauthorized = (code = "UNAUTHORIZED", message = "Unauthorized.") => new ApiError(401, code, message);
export const forbidden = (code = "FORBIDDEN", message = "Akses ditolak.") => new ApiError(403, code, message);
export const notFound = (code = "NOT_FOUND", message = "Tidak ditemukan.") => new ApiError(404, code, message);
export const conflict = (code: string, message: string, details?: unknown) => new ApiError(409, code, message, details);
export const unprocessable = (code: string, message: string, details?: unknown) => new ApiError(422, code, message, details);
export const tooManyRequests = (retryAfterSeconds: number, code = "RATE_LIMIT_EXCEEDED", message = "Terlalu banyak percobaan. Coba lagi nanti.") =>
  new ApiError(429, code, message, undefined, { "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))) });
export const serviceUnavailable = (retryAfterSeconds: number, code = "SERVICE_UNAVAILABLE", message = "Layanan sedang sibuk. Coba lagi sebentar lagi.") =>
  new ApiError(503, code, message, undefined, { "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds))) });

/** Go's generic 500 message (`response.InternalServerError` callers, e.g. voting/service.go). */
export const INTERNAL_MESSAGE = "Terjadi kesalahan pada sistem.";

export type ErrorLog = (line: string, err: unknown) => void;
const defaultLog: ErrorLog = (line, err) => console.error(line, err);

export function toErrorResponse(err: unknown, requestId: string, log: ErrorLog = defaultLog): Response {
  if (err instanceof ApiError) {
    return fail(err.status, err.code, err.message, err.details, err.headers);
  }
  if (err instanceof DbUnavailableError) {
    log(`[api] ${requestId} 503 database unavailable: ${err.message}`, undefined);
    const e = serviceUnavailable(err.retryAfterSeconds);
    return fail(e.status, e.code, e.message, undefined, e.headers);
  }
  if (err instanceof CommitConstraintError) {
    // A deferred key checked at COMMIT (e.g. a roll row removed while its voter_status row remains): the change
    // conflicts with data that still refers to it. Nothing was written. Logged: it usually means a missing step
    // in the transaction (the lock table orders voter_status before election_voters).
    log(`[api] ${requestId} 409 ${err.message}`, undefined);
    return fail(409, "CONSTRAINT_CONFLICT", "Perubahan ditolak karena masih dirujuk oleh data lain.", { constraint: err.constraint ?? null });
  }
  if (err instanceof ZodError) {
    const details = err.issues.map((i) => ({ field: i.path.join("."), message: i.message }));
    return fail(422, "VALIDATION_ERROR", "Data tidak valid.", details);
  }
  // Programming errors are 500s; they are named in the log so they are found within the one-hour log window.
  const kind = err instanceof PoolQueryInsideTransactionError || err instanceof LockOrderError ? `${(err as Error).name}: ` : "";
  log(`[api] ${requestId} 500 ${kind}${err instanceof Error ? err.message : String(err)}`, err);
  return fail(500, "INTERNAL_ERROR", INTERNAL_MESSAGE);
}
