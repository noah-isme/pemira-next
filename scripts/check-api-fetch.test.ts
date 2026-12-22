import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { findDirectFetches, stripComments } from "./check-api-fetch.mjs";

describe("check:fetch", () => {
  test("the repository has no direct API fetch outside the wrapper", () => {
    expect(findDirectFetches()).toEqual([]);
  });

  test("it finds fetch(, window.fetch(, XMLHttpRequest and axios, ignores comments, method names and tests", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-fetch-"));
    const src = path.join(dir, "src");
    fs.mkdirSync(path.join(src, "services"), { recursive: true });
    fs.writeFileSync(
      path.join(src, "services", "x.ts"),
      [
        "// fetch( in a comment is fine",
        "/* fetch( */ const a = 1",
        "const r = await fetch(`/api/v1/x`)",
        "const s = await window.fetch('/api/v1/y')",
        "const x = new XMLHttpRequest()",
        "import axios from 'axios'",
        "store.fetch(1); refetch(); this.#fetch(u)",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(src, "services", "x.test.ts"), "await fetch('/api/v1/x')");
    const found = findDirectFetches(src).map((f: { line: number; what: string }) => `${f.line}:${f.what}`);
    expect(found).toEqual(["3:fetch(", "4:window.fetch(", "5:XMLHttpRequest", "6:axios"]);
    expect(stripComments("a // fetch(\nb")).toBe(`a${" ".repeat(10)}\nb`); // same length, same line numbers
  });
});
