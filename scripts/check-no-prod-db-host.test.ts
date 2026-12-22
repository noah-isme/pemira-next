import { expect, test } from "vitest";
import { extractHost, findProdHostMatches } from "./check-no-prod-db-host";

test("extracts host from URL and bare host", () => {
  expect(extractHost("postgresql://u:p@Aws-0.Pooler.supabase.com:6543/db")).toBe("aws-0.pooler.supabase.com");
  expect(extractHost("db.example.com:5432")).toBe("db.example.com");
});

test("flags values equal to the prod host, ignoring scheme/port/case", () => {
  const prod = "postgresql://u:p@prod.example.com:6543/db";
  const vals = ["postgresql://x:y@prod.example.com:5432/other", "postgresql://x:y@dev.example.com:6543/db", "PROD.example.com"];
  expect(findProdHostMatches(prod, vals)).toEqual([vals[0], vals[2]]);
});

test("passes when none match; rejects empty prod host", () => {
  expect(findProdHostMatches("prod.example.com", ["dev.example.com"])).toEqual([]);
  expect(() => findProdHostMatches("", ["a"])).toThrow();
});
