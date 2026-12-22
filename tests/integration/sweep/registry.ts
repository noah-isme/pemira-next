/**
 * The route registry of the app: every Route Handler file under src/app, with its URL template and the HTTP
 * methods it exports. Derived from the file system, so a handler added by a later step is swept without
 * editing the test.
 */
import fs from "node:fs";
import path from "node:path";

export const APP_DIR = path.resolve(__dirname, "../../../src/app");
export const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;

export type RouteEntry = {
  /** e.g. /api/v1/elections/{electionID}/candidates */
  template: string;
  /** names of the dynamic segments, in order */
  params: string[];
  /** the last segment is `[...name]`: it matches one or more segments, after every other route */
  catchAll: boolean;
  file: string;
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/^route\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

export function discoverRoutes(appDir = APP_DIR): RouteEntry[] {
  return walk(appDir)
    .map((file) => {
      const segs = path.relative(appDir, path.dirname(file)).split(path.sep).filter(Boolean);
      const params: string[] = [];
      const catchAll = segs.some((s) => s.startsWith("[..."));
      const urlSegs = segs
        .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@")) // route groups and parallel slots
        .map((s) => {
          const m = /^\[(\.\.\.)?(\[)?(\w+)\]?\]$/.exec(s);
          if (!m) return s;
          params.push(m[3]);
          return `{${m[3]}}`;
        });
      return { template: `/${urlSegs.join("/")}`, params, catchAll, file };
    })
    .sort((a, b) => a.template.localeCompare(b.template));
}
