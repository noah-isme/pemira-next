/**
 * Executes the scenario against a base URL and returns normalized recordings.
 * Broken-in-Go rule: when the target is the Go oracle, a 5xx response is never
 * returned as a recording; it goes to `broken` instead (plan step 3).
 */
import { createHash } from "node:crypto";
import { IdMap, envelopeOf, maskString, normalizePath, normalizeValue, type NormalizeOptions } from "./normalize";
import type { AuthTransport, Session } from "./transport";
import type { BrokenEntry, Dyn, RecordedStep, SkippedEntry, Step, Vars } from "./types";

export interface RunOptions {
  baseUrl: string;
  transport: AuthTransport;
  /** Extra origins to mask (storage stub). The base URL origin is always masked. */
  origins?: string[];
  /** true when recording goldens from the Go oracle: 5xx goes to `broken`. */
  oracle: boolean;
  log?: (line: string) => void;
  /** Transport for the requests (default: global `fetch`). The integration suite dispatches to the Route Handlers in-process. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface RunResult {
  steps: RecordedStep[];
  broken: BrokenEntry[];
  skipped: SkippedEntry[];
}

const resolve = <T>(d: Dyn<T> | undefined, v: Vars): T | undefined =>
  typeof d === "function" ? (d as (v: Vars) => T)(v) : d;

export function buildPath(step: Step, vars: Vars): string {
  const path = step.route.replace(/\{(\w+)\}/g, (_m, name: string) => {
    const p = step.params?.[name];
    const val = p === undefined ? vars[name] : resolve(p, vars);
    if (val === undefined || val === "") throw new Error(`step ${step.id}: no value for {${name}}`);
    return encodeURIComponent(String(val));
  });
  const query = resolve(step.query, vars);
  if (!query || Object.keys(query).length === 0) return path;
  const qs = new URLSearchParams();
  for (const [k, val] of Object.entries(query)) qs.set(k, String(val));
  return `${path}?${qs.toString()}`;
}

function getPath(obj: unknown, dotted: string): unknown {
  const walk = (path: string) =>
    path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
  // Go handlers mix `{data: ...}` (response.Success) and bare payloads (response.JSON).
  const v = walk(dotted);
  if (v !== undefined) return v;
  return dotted.startsWith("data.") ? walk(dotted.slice(5)) : walk(`data.${dotted}`);
}

/** Summarize a ZIP (XLSX) by its entry names, read from the central directory. */
export function zipEntries(buf: Buffer): string[] {
  const names: string[] = [];
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) return names;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    names.push(buf.subarray(off + 46, off + 46 + nlen).toString("utf8"));
    off += 46 + nlen + elen + clen;
  }
  return names.sort();
}

async function readBody(res: Response, norm: NormalizeOptions): Promise<{ raw: unknown; body: unknown }> {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) return { raw: null, body: null };
  if (ct.includes("json")) {
    const text = buf.toString("utf8");
    try {
      const raw = JSON.parse(text) as unknown;
      return { raw, body: normalizeValue(raw, norm) };
    } catch {
      return { raw: text, body: { invalidJson: maskString(text.slice(0, 2000), norm) } };
    }
  }
  if (ct.startsWith("text/") || ct === "") {
    const text = buf.toString("utf8");
    return { raw: text, body: { text: maskString(text.slice(0, 4000), norm) } };
  }
  if (ct.includes("spreadsheetml") || ct.includes("zip")) {
    return { raw: null, body: { binary: "zip", entries: zipEntries(buf) } };
  }
  return { raw: null, body: { binary: ct, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex").slice(0, 16) } };
}

function bogusSession(): Session {
  return { label: "bogus", bearer: "not-a-valid-token", cookies: new Map([["pemira_access", "not-a-valid-token"]]) };
}

export async function runScenario(steps: Step[], opts: RunOptions): Promise<RunResult> {
  const ids = new IdMap();
  const base = opts.baseUrl.replace(/\/$/, "");
  const norm: NormalizeOptions = { ids, origins: [new URL(base).origin, ...(opts.origins ?? [])] };
  const sessions = new Map<string, Session>([["bogus", bogusSession()]]);
  const vars: Vars = {};
  const out: RunResult = { steps: [], broken: [], skipped: [] };
  const seen = new Set<string>();

  for (const step of steps) {
    if (seen.has(step.id)) throw new Error(`duplicate step id ${step.id}`);
    seen.add(step.id);
    const missing = (step.needs ?? []).filter((n) => vars[n] === undefined);
    if (step.as && !sessions.has(step.as)) missing.push(`session:${step.as}`);
    if (missing.length) {
      out.skipped.push({ id: step.id, method: step.method, route: step.route, reason: `missing ${missing.join(", ")}` });
      opts.log?.(`SKIP ${step.id} (missing ${missing.join(", ")})`);
      continue;
    }
    const path = buildPath(step, vars);
    const headers = new Headers({ Accept: "application/json", ...step.headers });
    let body: BodyInit | undefined;
    const json = resolve(step.json, vars);
    const parts = resolve(step.multipart, vars);
    if (parts) {
      const fd = new FormData();
      for (const p of parts) {
        if (p.file) fd.append(p.name, new Blob([Buffer.from(p.file.data)], { type: p.file.type }), p.file.filename);
        else fd.append(p.name, p.value ?? "");
      }
      body = fd;
    } else if (json !== undefined) {
      headers.set("Content-Type", "application/json");
      body = JSON.stringify(json);
    }
    opts.transport.apply(step.as ? sessions.get(step.as) : undefined, headers, step.method, base);
    const res = await (opts.fetch ?? fetch)(`${base}${path}`, {
      method: step.method,
      headers,
      body,
      redirect: step.noRedirect ? "manual" : "follow",
    });
    const { raw, body: nbody } = await readBody(res, norm);

    if (step.login && res.status < 300) {
      const s = opts.transport.capture(step.login, { headers: res.headers, body: raw });
      if (s) {
        sessions.set(step.login, s);
        if (s.refresh) vars[`refresh:${step.login}`] = s.refresh;
      }
    }
    if (step.capture && res.status < 300) {
      for (const [name, dotted] of Object.entries(step.capture)) {
        const val = getPath(raw, dotted);
        if (typeof val === "string" || typeof val === "number") vars[name] = val;
      }
    }

    const rec: RecordedStep = {
      id: step.id,
      as: step.as ?? null,
      method: step.method,
      route: step.route,
      path: normalizePath(path, norm),
      status: res.status,
      contentType: (res.headers.get("content-type") ?? "").split(";")[0].trim() || null,
      envelope: envelopeOf(raw),
      body: nbody,
    };
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      rec.location = loc ? maskString(loc, norm) : null;
    }
    if (opts.oracle && res.status >= 500) {
      out.broken.push({ id: step.id, method: step.method, route: step.route, status: res.status, body: nbody });
      opts.log?.(`5xx  ${step.id} ${step.method} ${path} -> ${res.status} (broken in Go, not golden)`);
      continue;
    }
    out.steps.push(rec);
    opts.log?.(`${String(res.status).padEnd(4)} ${step.id} ${step.method} ${path}`);
  }
  return out;
}
