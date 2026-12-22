/**
 * Reader for the machine-readable deviation register in docs/parity/deviations.md.
 *
 * The register is the markdown table between `<!-- deviations:begin -->` and
 * `<!-- deviations:end -->`. Columns (in this order):
 *
 *   | ID | Scope | Method | Target | Compare | From step | Summary |
 *
 *  - Scope `endpoint`: Target is a route template exactly as in the endpoint matrix
 *    (no trailing slash); Method is the HTTP method. Applies to every scenario step on
 *    that METHOD + route.
 *  - Scope `step`: Target is one scenario step id (Method `-`). For deviations that only
 *    show in one situation of an otherwise-equal endpoint (e.g. a request made with the
 *    token of a deactivated account).
 *  - Scope `table`: Target is `table` or `table.column` in the table snapshot.
 *  - Scope `page`: a page-level deviation (not an API contract); the comparer ignores it.
 *  - Compare: `skip` (not compared), `status` (status code compared, body not),
 *    `tally` (table only: compare per-group row counts on the listed key columns,
 *    given as `tally(col1,col2,...)`), `minus(a,b;c)` (endpoint/step only: status, content type and body
 *    compared, except that the top-level body fields a and b must be absent from the candidate and the value of
 *    c, which must be present on both sides, is not compared).
 *  - From step: the plan step from which Next.js differs. `compare --step N` activates
 *    exactly the rows with From step <= N; default: all rows.
 */
import { readFileSync } from "node:fs";

export type Scope = "endpoint" | "step" | "table" | "page";
export type CompareMode = { kind: "skip" } | { kind: "status" } | { kind: "tally"; keys: string[] } | { kind: "minus"; removed: string[]; changed: string[] };

export interface Deviation {
  id: string;
  scope: Scope;
  method: string;
  target: string;
  compare: CompareMode;
  fromStep: number;
  summary: string;
}

const BEGIN = "<!-- deviations:begin -->";
const END = "<!-- deviations:end -->";

function parseCompare(raw: string, id: string): CompareMode {
  const s = raw.trim();
  if (s === "skip") return { kind: "skip" };
  if (s === "status") return { kind: "status" };
  const list = (v: string | undefined) => (v ?? "").split(",").map((k) => k.trim()).filter(Boolean);
  const m = s.match(/^tally\(([^)]*)\)$/);
  if (m) return { kind: "tally", keys: list(m[1]) };
  const w = s.match(/^minus\(([^);]*)(?:;([^);]*))?\)$/);
  if (w) return { kind: "minus", removed: list(w[1]), changed: list(w[2]) };
  throw new Error(`deviation ${id}: unknown Compare value "${raw}"`);
}

const stripCode = (s: string) => s.trim().replace(/^`|`$/g, "").trim();

export function parseDeviations(markdown: string): Deviation[] {
  const b = markdown.indexOf(BEGIN);
  const e = markdown.indexOf(END);
  if (b < 0 || e < b) throw new Error("deviation register markers not found");
  const lines = markdown.slice(b + BEGIN.length, e).split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|"));
  const out: Deviation[] = [];
  const ids = new Set<string>();
  for (const line of lines.slice(2)) {
    const cells = line.slice(1, line.endsWith("|") ? -1 : undefined).split("|").map((c) => c.trim());
    if (cells.length < 7) throw new Error(`deviation row has ${cells.length} cells: ${line}`);
    const [id, scope, method, target, compare, from, ...rest] = cells;
    if (ids.has(id)) throw new Error(`duplicate deviation id ${id}`);
    ids.add(id);
    if (!["endpoint", "step", "table", "page"].includes(scope)) throw new Error(`deviation ${id}: bad scope ${scope}`);
    const t = stripCode(target);
    if (scope === "endpoint") {
      if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new Error(`deviation ${id}: bad method ${method}`);
      if (!t.startsWith("/") || (t.length > 1 && t.endsWith("/"))) throw new Error(`deviation ${id}: route must be a matrix template without trailing slash: ${t}`);
    }
    const fromStep = Number(from);
    if (!Number.isInteger(fromStep) || fromStep < 1) throw new Error(`deviation ${id}: bad From step ${from}`);
    const mode = parseCompare(stripCode(compare), id);
    if (mode.kind === "tally" && scope !== "table") throw new Error(`deviation ${id}: tally applies to tables only`);
    if (mode.kind === "minus" && scope !== "endpoint" && scope !== "step") throw new Error(`deviation ${id}: minus applies to endpoints and steps only`);
    out.push({ id, scope: scope as Scope, method, target: t, compare: mode, fromStep, summary: rest.join("|").trim() });
  }
  return out;
}

export function loadDeviations(path: string): Deviation[] {
  return parseDeviations(readFileSync(path, "utf8"));
}

export function activeAt(devs: Deviation[], step?: number): Deviation[] {
  return step === undefined ? devs : devs.filter((d) => d.fromStep <= step);
}

/** The deviation (if any) that governs one recorded scenario step. Step scope wins. */
export function deviationForStep(
  devs: Deviation[],
  rec: { id: string; method: string; route: string },
): Deviation | undefined {
  return (
    devs.find((d) => d.scope === "step" && d.target === rec.id) ??
    devs.find((d) => d.scope === "endpoint" && d.method === rec.method && d.target === rec.route)
  );
}
