/**
 * docs/parity/not-ported.md against the endpoint matrix and the Route Handlers (plan step 34): every Go route has a
 * handler or one recorded decision, never both.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverRoutes } from "../integration/sweep/registry";
import { loadDeviations } from "./lib/deviations";

const PARITY = join(__dirname, "../../docs/parity");
const read = (f: string) => readFileSync(join(PARITY, f), "utf8");
/** Without a trailing slash and with the parameters unnamed: Next's `{electionId}` is Go's `{electionID}`. */
const key = (method: string, route: string) => `${method} ${(route.length > 1 ? route.replace(/\/$/, "") : route).replace(/\{\w+\}/g, "{}")}`;

const matrix = [...read("endpoint-matrix.md").matchAll(/^\| (\d+) \| (\w+) \| `([^`]+)` \| [^|]+\| [^|]+\| [^|]+\| (used|alias|unused) \|/gm)].map(([, n, method, route, label]) => ({
  n,
  label,
  key: key(method, route),
}));
const doc = read("not-ported.md");
const table = doc.slice(doc.indexOf("<!-- not-ported:begin -->"), doc.indexOf("<!-- not-ported:end -->"));
const rows = [...table.matchAll(/^\| (\d+) \| (\w+) \| `([^`]+)` \| (\w+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)].map(([, n, method, route, label, decision, , deviation]) => ({
  n,
  label,
  key: key(method, route),
  decision,
  deviation: deviation.trim(),
}));
const handlers = new Set(
  discoverRoutes()
    .filter((r) => !r.catchAll)
    .flatMap((r) => [...readFileSync(r.file, "utf8").matchAll(/^export (?:const|async function|function) (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => key(m[1], r.template.replace(/^\/api\/v1(?=\/|$)/, "") || "/"))),
);

describe("not-ported.md", () => {
  it("every row is a route of the matrix, with its number and label, once", () => {
    expect(matrix).toHaveLength(162);
    expect(table.split("\n").filter((l) => /^\| \d/.test(l))).toHaveLength(rows.length);
    expect(new Set(rows.map((r) => r.n)).size).toBe(rows.length);
    for (const { n, label, key: k } of rows) expect({ n, label, key: k }).toEqual(matrix.find((m) => m.n === n));
  });

  it("every Go route has a handler or a recorded decision", () => {
    const recorded = new Set(rows.map((r) => r.key));
    expect(matrix.filter((m) => !handlers.has(m.key) && !recorded.has(m.key))).toEqual([]);
  });

  it("no route is both ported and listed", () => {
    expect(rows.filter((r) => handlers.has(r.key)).map((r) => r.key)).toEqual([]);
  });

  it("every deviation it names is registered", () => {
    const ids = new Set(loadDeviations(join(PARITY, "deviations.md")).map((d) => d.id));
    for (const r of rows) if (r.deviation !== "-") expect(ids.has(r.deviation), r.deviation).toBe(true);
  });
});
