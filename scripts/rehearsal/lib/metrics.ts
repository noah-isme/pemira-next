import fs from "node:fs";

/** One answered request. `stage` is a phase of `run` or a stage of `load`. */
export type Sample = {
  stage: string;
  route: string;
  status: number;
  ms: number;
  out: number;
  in: number;
  /** The `x-vercel-cache` header; null without one (a local server). */
  cache: string | null;
  /** The request ran src/proxy.ts. */
  proxied: boolean;
  /** `app`: the deployment. `static`: its files under /_next/static. `storage`: Supabase Storage directly. */
  kind: "app" | "static" | "storage";
};

/** `/api/v1/elections/3/candidates?page=1` -> `/api/v1/elections/{id}/candidates` */
export function routeOf(method: string, path: string): string {
  const plain = path.split("?")[0];
  if (plain.startsWith("/_next/static/")) return "GET /_next/static/*";
  return `${method} ${plain.replace(/\/\d+(?=\/|$)/g, "/{id}").replace(/\/[0-9a-f]{8}-[0-9a-f-]{27}(?=\/|$)/g, "/{uuid}")}`;
}

/** A cached answer or a static file costs a CDN request and no function invocation. */
export const invokes = (s: Pick<Sample, "kind" | "cache">) => s.kind === "app" && s.cache !== "HIT" && s.cache !== "STALE" && s.cache !== "PRERENDER";

export class Metrics {
  private waiting: string[] = [];
  readonly here: Sample[] = [];
  constructor(private readonly file: string) {}
  add(s: Sample): void {
    this.here.push(s);
    this.waiting.push(JSON.stringify(s));
    if (this.waiting.length >= 100) this.flush();
  }
  flush(): void {
    if (this.waiting.length > 0) fs.appendFileSync(this.file, `${this.waiting.join("\n")}\n`, { mode: 0o600 });
    this.waiting = [];
  }
  static read(file: string): Sample[] {
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n");
    lines.pop();
    return lines.map((l) => JSON.parse(l) as Sample);
  }
}

/** Nearest rank: the smallest value that at least p percent of the values do not exceed. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

const tally = (values: (string | number)[]) => {
  const n = new Map<string, number>();
  for (const v of values) n.set(String(v), (n.get(String(v)) ?? 0) + 1);
  return [...n].sort((a, b) => a[0].localeCompare(b[0])).map(([k, c]) => `${k}:${c}`).join(" ");
};

/** Time, status codes, size and cache use per route, the busiest first. */
export function perRoute(samples: readonly Sample[]): string[][] {
  const by = Map.groupBy(samples, (s) => s.route);
  const rows = [...by].sort((a, b) => b[1].length - a[1].length).map(([route, all]) => {
    // A refused sign-in is answered early; it would make sign-in look fast.
    const ok = all.filter((s) => s.status !== 429 && s.status !== 503).map((s) => s.ms);
    const ms = (p: number) => (ok.length > 0 ? String(Math.round(percentile(ok, p))) : "-");
    const avg = (f: (s: Sample) => number) => String(Math.round(all.reduce((n, s) => n + f(s), 0) / all.length));
    return [route, String(all.length), ms(50), ms(95), ms(99), tally(all.map((s) => s.status)), avg((s) => s.out), avg((s) => s.in), tally(all.map((s) => s.cache ?? "none"))];
  });
  return [["route", "n", "p50 ms", "p95", "p99", "status", "out B", "in B", "x-vercel-cache"], ...rows];
}

export function table(rows: readonly (readonly string[])[]): string {
  const width = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: readonly string[]) => `| ${width.map((w, i) => (r[i] ?? "").padEnd(w)).join(" | ")} |`;
  return [line(rows[0]), `|${width.map((w) => "-".repeat(w + 2)).join("|")}|`, ...rows.slice(1).map(line)].join("\n");
}
