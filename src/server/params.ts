import "server-only";

/**
 * Path and query parameter parsing shared by the Route Handlers (Go: `strconv.ParseInt(chi.URLParam(...))`).
 * A positive id is digits only and a safe integer; anything else is `null` and the handler answers Go's 400.
 */
export function parsePositiveId(v: string | string[] | undefined): number | null {
  if (typeof v !== "string" || !/^\d{1,16}$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Go's `parseIntQuery` (internal/candidate/http_handler.go): a missing, malformed or non-positive value gives the
 * default. Values above 2^31-1 also give the default here, so `(page-1)*limit` stays inside `bigint`.
 */
export function parsePositiveIntQuery(url: URL, key: string, def: number): number {
  const v = url.searchParams.get(key);
  if (v === null || v === "" || !/^\+?\d+$/.test(v)) return def;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647 ? n : def;
}
