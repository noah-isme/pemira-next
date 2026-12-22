import "server-only";
import { badRequest, unprocessable } from "../http/errors";
import type { PhaseKey } from "./phase";

/**
 * Request decoding of the admin election handlers, as Go's `json.Decoder` into typed structs: the body is an
 * object (or `null`), absent and `null` fields are unset, any other type mismatch is 400 "Body tidak valid.".
 */
export const invalidBody = () => badRequest("VALIDATION_ERROR", "Body tidak valid.");

export type Body = Record<string, unknown>;

export function asObject(v: unknown): Body {
  if (v === null || v === undefined) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw invalidBody();
  return v as Body;
}

export async function readBody(req: Request): Promise<Body> {
  let v: unknown;
  try {
    v = await req.json();
  } catch {
    throw invalidBody();
  }
  return asObject(v);
}

function field<T>(body: Body, key: string, is: (v: unknown) => v is T): T | null {
  const v = body[key];
  if (v === undefined || v === null) return null;
  if (!is(v)) throw invalidBody();
  return v;
}

export const str = (b: Body, k: string) => field(b, k, (v): v is string => typeof v === "string");
export const bool = (b: Body, k: string) => field(b, k, (v): v is boolean => typeof v === "boolean");
export const int = (b: Body, k: string) => field(b, k, (v): v is number => Number.isSafeInteger(v));

const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

/** An RFC 3339 instant, as Go's `time.Time` decodes it. */
export function time(b: Body, k: string): Date | null {
  const v = str(b, k);
  if (v === null) return null;
  const m = RFC3339.exec(v);
  const month = m ? Number(m[2]) : 0;
  const day = m ? Number(m[3]) : 0;
  if (!m || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(Number(m[1]), month, 0)).getUTCDate()) throw invalidBody();
  return new Date(v);
}

const PHASE_COLUMNS: Record<PhaseKey, [string, string]> = {
  REGISTRATION: ["registration_start_at", "registration_end_at"],
  VERIFICATION: ["verification_start_at", "verification_end_at"],
  CAMPAIGN: ["campaign_start_at", "campaign_end_at"],
  QUIET_PERIOD: ["quiet_start_at", "quiet_end_at"],
  VOTING: ["voting_start_at", "voting_end_at"],
  RECAP: ["recap_start_at", "recap_end_at"],
};

export const WINDOW_FIELDS = Object.values(PHASE_COLUMNS).flat();

const invalidKey = () => unprocessable("INVALID_PHASE_KEY", "Key tahapan tidak valid atau tidak lengkap.");
const overlap = () => badRequest("PHASE_TIME_CONFLICT", "Rentang waktu tahapan bertabrakan.");

/** Go's validatePhaseInputs: all six phases, once each, start before end, no overlap. Returns column values. */
export function phaseColumns(body: Body): Record<string, Date> {
  const raw = body.phases ?? [];
  if (!Array.isArray(raw)) throw invalidBody();
  const phases = raw.map((p) => {
    const o = asObject(p);
    return { key: str(o, "key") ?? "", start: time(o, "start_at"), end: time(o, "end_at") };
  });
  if (phases.length === 0) throw invalidKey();
  const seen = new Set<string>();
  const out: Record<string, Date> = {};
  const windows: { start: number; end: number }[] = [];
  for (const p of phases) {
    if (!Object.hasOwn(PHASE_COLUMNS, p.key) || seen.has(p.key)) throw invalidKey();
    seen.add(p.key);
    if (!p.start || !p.end) throw invalidKey();
    if (p.start >= p.end) throw overlap();
    const [s, e] = PHASE_COLUMNS[p.key as PhaseKey];
    out[s] = p.start;
    out[e] = p.end;
    windows.push({ start: p.start.getTime(), end: p.end.getTime() });
  }
  if (seen.size !== Object.keys(PHASE_COLUMNS).length) throw invalidKey();
  windows.sort((a, b) => a.start - b.start);
  if (windows.some((w, i) => i > 0 && windows[i - 1].end > w.start)) throw overlap();
  return out;
}
