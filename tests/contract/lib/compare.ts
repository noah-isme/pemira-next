/**
 * Comparer: golden recording (Go oracle) vs candidate recording (Next.js), both
 * produced by the runner and already normalized. Skips exactly the entries the
 * deviation register governs and nothing else.
 */
import { deviationForStep, type Deviation } from "./deviations";
import { envelopeOf } from "./normalize";
import type { TableSnapshot } from "./snapshot";
import type { RecordedStep } from "./types";

export interface Diff {
  id: string;
  kind: "missing-in-candidate" | "extra-in-candidate" | "status" | "envelope" | "content-type" | "location" | "body" | "table";
  detail: string;
}

export interface CompareReport {
  compared: string[];
  skipped: { id: string; deviation: string }[];
  statusOnly: { id: string; deviation: string }[];
  diffs: Diff[];
  /** Deviation rows (endpoint/step scope) that matched no recorded step. */
  unusedDeviations: string[];
}

/** First difference between two JSON values, as a path + both values. */
export function firstDifference(a: unknown, b: unknown, path = "$"): string | null {
  if (a === b) return null;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") {
    return `${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array vs object`;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path}: length ${a.length} != ${b.length}`;
    for (let i = 0; i < a.length; i++) {
      const d = firstDifference(a[i], b[i], `${path}[${i}]`);
      if (d) return d;
    }
    return null;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
  for (const k of [...keys].sort()) {
    if (!(k in ao)) return `${path}.${k}: missing in golden`;
    if (!(k in bo)) return `${path}.${k}: missing in candidate`;
    const d = firstDifference(ao[k], bo[k], `${path}.${k}`);
    if (d) return d;
  }
  return null;
}

/**
 * `minus(removed;changed)`: the golden and the candidate with those top-level fields taken out, or the reason
 * the candidate does not honour the deviation (a removed field still there, a changed one missing).
 */
function withoutFields(g: RecordedStep, c: RecordedStep, mode: { removed: string[]; changed: string[] }): { g: RecordedStep; c: RecordedStep; broken: string[] } {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const drop = (s: RecordedStep): RecordedStep => {
    if (!isObject(s.body)) return s;
    const body = Object.fromEntries(Object.entries(s.body).filter(([k]) => !mode.removed.includes(k) && !mode.changed.includes(k)));
    return { ...s, body, envelope: envelopeOf(body) };
  };
  const has = (s: RecordedStep, k: string) => isObject(s.body) && k in s.body;
  const broken = [
    ...mode.removed.filter((k) => has(c, k)).map((k) => `$.${k}: must be absent in candidate`),
    ...mode.changed.filter((k) => has(g, k) !== has(c, k)).map((k) => `$.${k}: missing in ${has(g, k) ? "candidate" : "golden"}`),
  ];
  return { g: drop(g), c: drop(c), broken };
}

export function compareSteps(golden: RecordedStep[], candidate: RecordedStep[], devs: Deviation[]): CompareReport {
  const report: CompareReport = { compared: [], skipped: [], statusOnly: [], diffs: [], unusedDeviations: [] };
  const cand = new Map(candidate.map((s) => [s.id, s]));
  const used = new Set<string>();
  for (const recorded of golden) {
    let g = recorded;
    const dev = deviationForStep(devs, g);
    if (dev) used.add(dev.id);
    if (dev?.compare.kind === "skip") {
      report.skipped.push({ id: g.id, deviation: dev.id });
      continue;
    }
    let c = cand.get(g.id);
    if (!c) {
      report.diffs.push({ id: g.id, kind: "missing-in-candidate", detail: `${g.method} ${g.route}` });
      continue;
    }
    if (g.status !== c.status) report.diffs.push({ id: g.id, kind: "status", detail: `${g.status} != ${c.status}` });
    if (dev?.compare.kind === "status") {
      report.statusOnly.push({ id: g.id, deviation: dev.id });
      continue;
    }
    report.compared.push(g.id);
    if (dev?.compare.kind === "minus") {
      const m = withoutFields(g, c, dev.compare);
      for (const detail of m.broken) report.diffs.push({ id: g.id, kind: "body", detail });
      ({ g, c } = m);
    }
    if (g.envelope !== c.envelope) report.diffs.push({ id: g.id, kind: "envelope", detail: `${g.envelope} != ${c.envelope}` });
    if (g.contentType !== c.contentType) report.diffs.push({ id: g.id, kind: "content-type", detail: `${g.contentType} != ${c.contentType}` });
    if ((g.location ?? null) !== (c.location ?? null)) report.diffs.push({ id: g.id, kind: "location", detail: `${g.location} != ${c.location}` });
    const d = firstDifference(g.body, c.body);
    if (d) report.diffs.push({ id: g.id, kind: "body", detail: d });
  }
  const goldenIds = new Set(golden.map((g) => g.id));
  for (const c of candidate) {
    if (goldenIds.has(c.id)) continue;
    // A step absent from the golden is either broken in Go (listed separately) or new.
    const dev = deviationForStep(devs, c);
    if (dev) {
      used.add(dev.id);
      continue;
    }
    report.diffs.push({ id: c.id, kind: "extra-in-candidate", detail: `${c.method} ${c.route} (no golden: broken in Go or new step)` });
  }
  report.unusedDeviations = devs.filter((d) => (d.scope === "endpoint" || d.scope === "step") && !used.has(d.id)).map((d) => d.id);
  return report;
}

function tallyOf(rows: unknown[], keys: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = JSON.stringify(keys.map((key) => (r as Record<string, unknown>)[key] ?? null));
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

function dropColumns(rows: unknown[], cols: string[]): unknown[] {
  if (cols.length === 0) return rows;
  return rows.map((r) => {
    const o = { ...(r as Record<string, unknown>) };
    for (const c of cols) delete o[c];
    return o;
  });
}

/** Column names of a snapshot table: recorded, else the keys of its rows; null when neither is known. */
export function columnsOf(t: TableSnapshot): Set<string> | null {
  if (t.columns) return new Set(t.columns);
  if (t.rows.length === 0) return null;
  const s = new Set<string>();
  for (const r of t.rows) for (const k of Object.keys(r as object)) s.add(k);
  return s;
}

/**
 * Columns that exist on one side only (the target schema dropped, renamed or added them, e.g. `votes.ballot_scan_id`,
 * `tps_qr.qr_token` -> `secret`, `user_accounts.activated_at`). Table snapshots are compared on the columns common
 * to both schemas only; the schema differences themselves are accounted for in docs/parity/schema-target-diff.md.
 */
export function oneSidedColumns(g: TableSnapshot, c: TableSnapshot): string[] {
  const a = columnsOf(g);
  const b = columnsOf(c);
  if (!a || !b) return [];
  return [...new Set([...a, ...b])].filter((k) => !(a.has(k) && b.has(k))).sort();
}

export function compareSnapshots(golden: TableSnapshot[], candidate: TableSnapshot[], devs: Deviation[]): Diff[] {
  const diffs: Diff[] = [];
  const tableDevs = devs.filter((d) => d.scope === "table");
  const cand = new Map(candidate.map((t) => [t.table, t]));
  for (const g of golden) {
    const id = `table:${g.table}`;
    const whole = tableDevs.find((d) => d.target === g.table);
    if (whole?.compare.kind === "skip") continue;
    const c = cand.get(g.table);
    if (!c) {
      diffs.push({ id, kind: "table", detail: "table missing in candidate snapshot" });
      continue;
    }
    if (c.schema === null && c.count === null && g.schema !== null) {
      diffs.push({ id, kind: "table", detail: "table does not exist in the candidate schema (register it as a table deviation)" });
      continue;
    }
    if (whole?.compare.kind === "tally") {
      const a = tallyOf(g.rows, whole.compare.keys);
      const b = tallyOf(c.rows, whole.compare.keys);
      const d = firstDifference(Object.fromEntries([...a].sort()), Object.fromEntries([...b].sort()), `$.${g.table}.tally`);
      if (d) diffs.push({ id, kind: "table", detail: d });
      continue;
    }
    if (g.count !== c.count) {
      diffs.push({ id, kind: "table", detail: `row count ${g.count} != ${c.count}` });
      continue;
    }
    const cols = [
      ...tableDevs.filter((d) => d.target.startsWith(`${g.table}.`)).map((d) => d.target.slice(g.table.length + 1)),
      ...oneSidedColumns(g, c),
    ];
    const d = firstDifference(dropColumns(g.rows, cols), dropColumns(c.rows, cols), `$.${g.table}`);
    if (d) diffs.push({ id, kind: "table", detail: d });
  }
  return diffs;
}
