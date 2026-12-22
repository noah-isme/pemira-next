import "server-only";

/**
 * `raw` as a same-origin path (path, query, fragment) that is safe in a `Location` header, or null if it is
 * anything else: an absolute or protocol-relative URL, a backslash or control character (URL parsers rewrite
 * or drop them), or a path that turns into `//host` once its dot segments are resolved.
 */
export function sameOriginPath(raw: string): string | null {
  if (raw.length > 2048 || !raw.startsWith("/") || /[\\\u0000-\u0020\u007f]/.test(raw)) return null;
  const base = "http://same-origin.invalid";
  let u: URL;
  try {
    u = new URL(raw, base);
  } catch {
    return null;
  }
  if (u.origin !== base || u.pathname.startsWith("//")) return null;
  return `${u.pathname}${u.search}${u.hash}`;
}
