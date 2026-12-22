// @vitest-environment node
// docs/parity/schema-target-diff.md must account for every object of the oracle baseline (plan step 10).
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ROOT } from "./helpers";

const baseline = readFileSync(join(ROOT, "db", "baseline", "schema.sql"), "utf8");
const doc = readFileSync(join(ROOT, "docs", "parity", "schema-target-diff.md"), "utf8");

const all = (re: RegExp) => [...baseline.matchAll(re)].map((m) => m[1]!);

function baselineColumns(): string[] {
  const out: string[] = [];
  for (const m of baseline.matchAll(/^CREATE TABLE (?:\w+)\.(\w+) \(\n([\s\S]*?)\n\);/gm)) {
    const table = m[1]!;
    for (const line of m[2]!.split("\n")) {
      const col = /^ {4}"?([a-z_]+)"? /.exec(line)?.[1];
      if (col && col !== "CONSTRAINT") out.push(`${table}.${col}`);
    }
  }
  return out;
}

describe("schema-target-diff.md accounts for the whole baseline", () => {
  const cases: [string, string[]][] = [
    ["types", all(/^CREATE TYPE myschema\.(\w+)/gm)],
    ["functions", all(/^CREATE FUNCTION myschema\.(\w+)/gm)],
    ["tables", all(/^CREATE TABLE \w+\.(\w+) \(/gm)],
    ["columns", baselineColumns()],
    ["sequences", all(/^CREATE SEQUENCE public\.(\w+)/gm)],
    ["indexes", all(/^CREATE (?:UNIQUE )?INDEX (\w+)/gm)],
    ["constraints", [...all(/ADD CONSTRAINT (\w+)/g), ...all(/^ {4}CONSTRAINT (\w+) CHECK/gm)]],
    ["triggers", all(/^CREATE TRIGGER (\w+)/gm)],
  ];

  for (const [kind, names] of cases) {
    it(`mentions every baseline ${kind}`, () => {
      expect(names.length, kind).toBeGreaterThan(0);
      const missing = names.filter((n) => !doc.includes(`\`${n}\``) && !doc.includes(`\`myschema.${n}()\``));
      expect(missing).toEqual([]);
    });
  }

  it("names the items the acceptance calls out", () => {
    for (const n of ["migration_history", "schema_migrations", "registration_tokens", "elections.online_max_sessions_per_voter", "elections.tps_require_ballot_qr"]) {
      expect(doc).toContain(`\`${n}\``);
    }
    expect(doc).toMatch(/`elections\.tps_require_ballot_qr`[^\n]*\| dropped \|/);
    expect(doc).toMatch(/Kept:[^\n]*`elections\.online_max_sessions_per_voter`/);
  });

  it("gives every foreign key of the baseline with its delete action", () => {
    const fks = [...baseline.matchAll(/ADD CONSTRAINT (\w+) FOREIGN KEY[^;]*?(ON DELETE (?:CASCADE|SET NULL|RESTRICT))?;/g)];
    expect(fks.length).toBeGreaterThan(50);
    for (const fk of fks) {
      const action = fk[2] ?? "ON DELETE NO ACTION";
      const row = doc.split("\n").find((l) => l.startsWith(`| \`${fk[1]}\` |`));
      expect(row, fk[1]).toBeDefined();
      expect(row, fk[1]).toContain(action);
    }
  });

  it("has no unresolved row", () => {
    expect(doc).not.toMatch(/\bTODO\b/);
  });
});
