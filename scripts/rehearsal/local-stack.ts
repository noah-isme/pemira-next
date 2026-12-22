// tsx scripts/rehearsal/local-stack.ts up|down|status|env [--tight]
//
// A deployment to rehearse the rehearsal on: the e2e stack (tests/e2e/support/stack-next.ts) under its own names and
// ports, with an EMPTY migrated Postgres, the Storage stand-in and a production build. `env` prints the variables the
// rehearsal:* commands need with --rehearse-local. --tight starts it with the app's own sign-in limits.
import fs from "node:fs";
import path from "node:path";

const BUCKETS = JSON.parse(fs.readFileSync(path.join(__dirname, "../../db/storage/buckets.json"), "utf8")).buckets as Record<string, { env: string; default: string }>;
const tight = process.argv.includes("--tight");
Object.assign(process.env, {
  E2E_NEXTMODE_CONTAINER: "pemira-next-pg-rehearsal",
  E2E_NEXTMODE_EMPTY: "1",
  E2E_NEXTMODE_PG_PORT: "55447",
  E2E_NEXTMODE_NEXT_PORT: "3117",
  E2E_NEXTMODE_STORAGE_PORT: "18098",
  E2E_NEXTMODE_WORK: path.join(process.env.XDG_CACHE_HOME ?? path.join(process.env.HOME ?? "/tmp", ".cache"), "pemira-next-rehearsal"),
  E2E_NEXTMODE_ENV: JSON.stringify(
    tight
      ? { AUTH_PAIR_LIMIT: "5", AUTH_IDENTIFIER_LIMIT: "30", AUTH_IP_LIMIT_PER_MINUTE: "20", AUTH_HASH_CAP_PER_MINUTE: "30" }
      : { AUTH_PAIR_LIMIT: "50", AUTH_IDENTIFIER_LIMIT: "100", AUTH_IP_LIMIT_PER_MINUTE: "600", AUTH_HASH_CAP_PER_MINUTE: "1200" },
  ),
});

(async () => {
  const stack = await import("../../tests/e2e/support/stack-next");
  const cmd = process.argv[2];
  if (cmd === "up") await stack.up();
  else if (cmd === "down") await stack.down();
  else if (cmd === "status") stack.status();
  else if (cmd === "env") {
    const env = { DATABASE_URL: stack.urls.database, SUPABASE_URL: stack.urls.storage, SUPABASE_SECRET_KEY: stack.STORAGE_KEY, ...Object.fromEntries(Object.values(BUCKETS).map((b) => [b.env, b.default])) };
    console.log(Object.entries(env).map(([k, v]) => `export ${k}='${v}'`).join("\n"));
  } else {
    console.error("usage: tsx scripts/rehearsal/local-stack.ts up|down|status|env [--tight]");
    process.exit(2);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
