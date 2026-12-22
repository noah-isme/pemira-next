/**
 * Integrity of the committed golden recording (tests/contract/golden/), so CI needs
 * no Go toolchain to know the goldens are usable.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadDeviations } from "./lib/deviations";
import type { BrokenEntry, RecordedStep } from "./lib/types";
import { STEPS } from "./scenario/steps";

const DIR = join(__dirname, "golden");
const ROOT = join(__dirname, "../..");
const present = existsSync(join(DIR, "index.json"));

describe.skipIf(!present)("committed golden recording", () => {
  const index = present
    ? (JSON.parse(readFileSync(join(DIR, "index.json"), "utf8")) as { oracle: string; steps: { id: string; status: number }[]; skipped: unknown[] })
    : { oracle: "", steps: [], skipped: [] };
  const files = present ? readdirSync(join(DIR, "steps")) : [];
  const broken = present ? (JSON.parse(readFileSync(join(DIR, "broken-in-go.json"), "utf8")) as BrokenEntry[]) : [];

  it("was recorded from the Go oracle with no skipped step", () => {
    expect(index.oracle).toBe("go");
    expect(index.skipped).toEqual([]);
  });

  it("contains no 5xx response (broken-in-Go rule)", () => {
    for (const f of files) {
      const s = JSON.parse(readFileSync(join(DIR, "steps", f), "utf8")) as RecordedStep;
      expect(s.status, f).toBeLessThan(500);
    }
    for (const s of index.steps) expect(s.status, s.id).toBeLessThan(500);
  });

  it("index and step files agree, and every scenario step is golden or broken in Go", () => {
    expect(new Set(files)).toEqual(new Set(index.steps.map((s) => `${s.id}.json`)));
    const accounted = new Set([...index.steps.map((s) => s.id), ...broken.map((b) => b.id)]);
    expect(STEPS.map((s) => s.id).filter((id) => !accounted.has(id))).toEqual([]);
  });

  it("every broken-in-Go step has a decision in the deviation register", () => {
    const devs = loadDeviations(join(ROOT, "docs/parity/deviations.md"));
    for (const b of broken) {
      expect(b.status).toBeGreaterThanOrEqual(500);
      expect(devs.some((d) => d.scope === "step" && d.target === b.id && d.id.startsWith("BIW-")), b.id).toBe(true);
    }
  });

  it("every broken-in-Go step is listed in the matrix section 9", () => {
    const matrix = readFileSync(join(ROOT, "docs/parity/endpoint-matrix.md"), "utf8");
    const sec = matrix.slice(matrix.indexOf("## 9. Broken in Go"), matrix.indexOf("## 10."));
    for (const b of broken) expect(sec, b.id).toContain(b.id);
  });

  it("holds no unmasked secret-looking values", () => {
    const all = files.map((f) => readFileSync(join(DIR, "steps", f), "utf8")).join("\n") + readFileSync(join(DIR, "snapshot.json"), "utf8");
    expect(all).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./); // JWT
    expect(all).not.toMatch(/\$2[aby]\$\d{2}\$/); // bcrypt
    expect(all).not.toMatch(/127\.0\.0\.1:\d+/); // local origins are masked
  });
});
