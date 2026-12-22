/**
 * Response normalizer for the golden contract harness (plan step 3).
 *
 * Masks everything that legitimately differs between two runs on freshly seeded
 * databases (generated ids, timestamps, tokens, random hex) and keeps everything
 * that is contract: status, envelope shape, keys, value types, seeded ids, counts,
 * messages and error codes.
 *
 * Rules (documented in tests/contract/README.md):
 *  - Generated ids: a number >= GENERATED_ID_MIN under an id-like key (`id`, `*_id`,
 *    `*Id`, `*ID`) is renumbered by first appearance across the whole run
 *    (`<id:1>`, `<id:2>`, ...). Seeded ids (< GENERATED_ID_MIN) are kept, so a wrong
 *    foreign key is still a diff. The same map is applied to request paths.
 *  - Timestamps: ISO-8601 dates/datetimes anywhere inside a string become `<ts>`;
 *    an hour bucket (`HH:00`) under an hour/bucket/label key becomes `<hh:00>`.
 *  - Tokens: bcrypt hashes become `<bcrypt>`, JWTs become `<jwt>`; hex runs of 16+ chars
 *    (or 8+ right after `_`, as in `vqr_<hex>_1_2`) become `<hex:N>`; base64url
 *    runs of 32+ chars become `<b64>`.
 *  - Candidate ballot-QR tokens `CAND<id>-<12 random>` become `CAND<id>-<rand:12>`.
 *  - UUIDs are renumbered by first appearance (`<uuid:N>`), like generated ids.
 *  - Local stub origins (storage stub, API base URL) become `<origin>`.
 *  - null stays null, so "value present" vs "value absent" is still compared.
 */

export const GENERATED_ID_MIN = 1000;

const ID_KEY = /^(id|.*_id|.*Id|.*ID)$/;
/** Keys whose `HH:00` values are run-time hour buckets (not fixed opening hours). */
const HOUR_KEY = /(hour|Hour|bucket|label)$/;
const ISO_RE =
  /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?(?: [+-]\d{4} [A-Z+0-9-]+)?)?/g;
const BCRYPT_RE = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Candidate ballot-QR token (pemira-api/internal/candidate): CAND<candidateId>-<12 random base64url>. */
const CAND_QR_RE = /CAND(\d+)-[A-Za-z0-9_-]{12}(?![A-Za-z0-9_-])/g;
const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const HEX_RE = /[0-9a-fA-F]{16,}/g;
/** Short random hex inside a prefixed token, e.g. vqr_1ec2b37c_1_2 (8..15 hex chars after `_`). */
const SHORT_HEX_RE = /(?<=_)[0-9a-f]{8,15}(?=_|\b)/g;
const B64_RE = /[A-Za-z0-9_-]{32,}/g;
const HOUR_RE = /^\d{2}:00(?::00)?$/;

export class IdMap {
  private map = new Map<number, number>();
  private uuids = new Map<string, number>();
  /** Random UUIDs (media, branding file ids) are renumbered like generated ids. */
  maskUuid(u: string): string {
    const key = u.toLowerCase();
    if (/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(key)) return u;
    let k = this.uuids.get(key);
    if (k === undefined) {
      k = this.uuids.size + 1;
      this.uuids.set(key, k);
    }
    return `<uuid:${k}>`;
  }
  mask(n: number): string | number {
    if (!Number.isInteger(n) || n < GENERATED_ID_MIN) return n;
    let k = this.map.get(n);
    if (k === undefined) {
      k = this.map.size + 1;
      this.map.set(n, k);
    }
    return `<id:${k}>`;
  }
  /** Mask a numeric id that appears as text, e.g. "1003". */
  maskText(s: string): string {
    const n = Number(s);
    const m = this.mask(n);
    return typeof m === "string" ? m : s;
  }
}

export interface NormalizeOptions {
  ids: IdMap;
  /** Origins to replace with `<origin>` (storage stub, API base). */
  origins?: string[];
}

export function maskString(s: string, opts: NormalizeOptions, key?: string): string {
  let out = s;
  for (const o of opts.origins ?? []) if (o) out = out.split(o).join("<origin>");
  out = out.replace(BCRYPT_RE, "<bcrypt>");
  out = out.replace(UUID_RE, (m) => opts.ids.maskUuid(m));
  out = out.replace(CAND_QR_RE, (_m, d: string) => `CAND${opts.ids.maskText(d)}-<rand:12>`);
  out = out.replace(JWT_RE, "<jwt>");
  out = out.replace(ISO_RE, "<ts>");
  out = out.replace(HEX_RE, (m) => `<hex:${m.length}>`);
  out = out.replace(SHORT_HEX_RE, (m) => `<hex:${m.length}>`);
  out = out.replace(B64_RE, "<b64>");
  if (key && HOUR_KEY.test(key) && HOUR_RE.test(out)) out = "<hh:00>";
  if (key && ID_KEY.test(key) && /^\d+$/.test(out)) out = opts.ids.maskText(out);
  return out;
}

export function normalizeValue(v: unknown, opts: NormalizeOptions, key?: string): unknown {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v === "number") {
    if (key && ID_KEY.test(key)) return opts.ids.mask(v);
    return v;
  }
  if (typeof v === "string") return maskString(v, opts, key);
  if (typeof v === "boolean") return v;
  if (Array.isArray(v)) {
    // Arrays under an id-like key (e.g. candidate_ids) are masked element-wise.
    return v.map((x) => normalizeValue(x, opts, key && ID_KEY.test(key) ? key : undefined));
  }
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as object)) {
      // Object keys that are themselves timestamps or generated ids are masked too.
      const nk = maskString(k, opts);
      out[nk] = normalizeValue((v as Record<string, unknown>)[k], opts, k);
    }
    return out;
  }
  return String(v);
}

export function normalizePath(path: string, opts: NormalizeOptions): string {
  const [p, q] = path.split("?", 2);
  const np = p
    .split("/")
    .map((seg) => (/^\d+$/.test(seg) ? opts.ids.maskText(seg) : maskString(decodeURIComponent(seg), opts)))
    .join("/");
  if (q === undefined) return np;
  const params = new URLSearchParams(q);
  const parts: string[] = [];
  for (const [k, val] of params) {
    if (k === "_t" || k === "t") parts.push(`${k}=<cachebuster>`);
    else parts.push(`${k}=${maskString(val, opts, k)}`);
  }
  return `${np}?${parts.join("&")}`;
}

/** Envelope classification used by the comparer and in golden files. */
export function envelopeOf(body: unknown): string {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return "non-object";
  const keys = Object.keys(body as object).sort();
  if (keys.includes("data") && !keys.includes("code")) return `success{${keys.join(",")}}`;
  if (keys.includes("code") && keys.includes("message")) return `error{${keys.join(",")}}`;
  return `other{${keys.join(",")}}`;
}
