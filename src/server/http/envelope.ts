import "server-only";

/**
 * The response envelope of the Go API (`pemira-api/internal/http/response/response.go`), kept for parity:
 *   success: `{ "data": ... }`
 *   error:   `{ "code": "...", "message": "..." }` plus `"details"` only when there are details (Go: omitempty).
 * JSON is written with `Content-Type: application/json` (Go writes exactly that, without a charset).
 */
export type SuccessBody<T> = { data: T };
export type ErrorBody = { code: string; message: string; details?: unknown };

const JSON_TYPE = "application/json";

function json(status: number, body: unknown, headers?: HeadersInit): Response {
  const h = new Headers(headers);
  h.set("Content-Type", JSON_TYPE);
  // Go's json.Encoder ends every body with a newline; the contract compares parsed JSON, not bytes.
  return new Response(JSON.stringify(body), { status, headers: h });
}

/** `{ data }` with the given status (default 200). */
export function ok<T>(data: T, status = 200, headers?: HeadersInit): Response {
  return json(status, { data } satisfies SuccessBody<T>, headers);
}

/** A bare JSON payload (Go's `response.JSON`, used by a few handlers that skip the envelope). */
export function rawJson(body: unknown, status = 200, headers?: HeadersInit): Response {
  return json(status, body, headers);
}

/** `{ code, message[, details] }`. */
export function errorBody(code: string, message: string, details?: unknown): ErrorBody {
  return details === undefined || details === null ? { code, message } : { code, message, details };
}

export function fail(status: number, code: string, message: string, details?: unknown, headers?: HeadersInit): Response {
  return json(status, errorBody(code, message, details), headers);
}

/** 204 without a body. */
export function noContent(headers?: HeadersInit): Response {
  return new Response(null, { status: 204, headers });
}
