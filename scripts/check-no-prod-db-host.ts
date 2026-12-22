/**
 * Fails if any given DATABASE_URL (or bare host) points at the production DB host.
 * Usage: node --experimental-strip-types scripts/check-no-prod-db-host.ts <prodHost> <value>...
 * Values may be full postgres URLs or hosts. Exit 1 on match.
 */
export function extractHost(value: string): string {
  const v = value.trim();
  if (v.includes("://")) {
    try {
      return new URL(v).hostname.toLowerCase();
    } catch {
      /* fall through to bare-host handling */
    }
  }
  return v.replace(/:\d+$/, "").toLowerCase();
}

export function findProdHostMatches(prodHost: string, values: string[]): string[] {
  const prod = extractHost(prodHost);
  if (!prod) throw new Error("prod host must not be empty");
  return values.filter((v) => extractHost(v) === prod);
}

function main(argv: string[]) {
  const [prodHost, ...values] = argv;
  if (!prodHost || values.length === 0) {
    console.error("usage: check-no-prod-db-host.ts <prodHost> <value>...");
    return 2;
  }
  const bad = findProdHostMatches(prodHost, values);
  if (bad.length > 0) {
    console.error(`FAIL: ${bad.length} value(s) point at the production DB host`);
    return 1;
  }
  console.log("OK: no value points at the production DB host");
  return 0;
}

if (process.argv[1]?.endsWith("check-no-prod-db-host.ts")) process.exit(main(process.argv.slice(2)));
