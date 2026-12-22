// pnpm test:pooler [--rehearse-local]            leaves nothing behind (its writes are rolled back)
//
// The pooler-specific smoke suite (plan "Databases"): the cases of src/server/preview/pooler-cases.ts through the app's
// own data access (src/server/db.ts) on DATABASE_URL exactly as deployed. The deployed app runs the same cases from
// inside a function (POST /api/preview/checks, previews only). Not a vitest suite, because a test reporter prints
// whole error objects, connection details included.
// Refuses to run, by the same code and rules as db:reset:remote (lib/voting-guard.mjs) and with no override, while
// any vote row exists or any election has voting open.
import { getPool, withTx } from "@/server/db";
import { runPoolerCases } from "@/server/preview/pooler-cases";
import { pointAppAt } from "./lib/app-env.mjs";
import { runRemoteCommand } from "./lib/remote-cli.mjs";
import { resolveRemoteDatabase } from "./lib/remote-env.mjs";
import { createRedactor, describeError } from "./lib/redact.mjs";
import { assertNoVoting } from "./lib/voting-guard.mjs";

await runRemoteCommand("test:pooler", {}, async ({ env, rehearse, say }) => {
  const remote = resolveRemoteDatabase({ rehearse, env });
  pointAppAt(remote, env);
  const redact = createRedactor(remote.secrets);
  try {
    await withTx((tx) => assertNoVoting({ query: async (sql, params) => (await tx.query(sql, params)).rows }, { what: "run the pooler suite" }), { readOnly: true });
    const results = await runPoolerCases(
      (e) => describeError(e, redact),
      (r) => say(r.ok ? `ok   ${r.name}: ${r.detail}` : `FAIL ${r.name}: ${r.error}`),
    );
    const failed = results.filter((r) => !r.ok).length;
    say(failed === 0 ? `all ${results.length} cases passed` : `${failed} of ${results.length} cases FAILED`);
    return failed === 0 ? 0 : 1;
  } finally {
    await getPool().end();
  }
});
