// Frame shared by the *:remote commands: strict options, redacted output, the session-mode connection.
import readline from "node:readline/promises";
import { parseArgs } from "./db.mjs";
import { createRedactor, describeError, installOutputGuard } from "./redact.mjs";
import { describeSources, loadRemoteEnv, projectIdentity, RemoteConfigError, resolveRemoteDatabase } from "./remote-env.mjs";

/** A command that decided not to act (exit 3), as opposed to one that failed (exit 2). */
export class RefusedError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "RefusedError";
  }
}

/**
 * @typedef {{ opts: Record<string, string | boolean>, env: import("./remote-env.mjs").Env, rehearse: boolean, target: string, say: (m: string) => void }} RemoteContext
 */

/**
 * Runs a remote command. Exit codes: what `fn` returns (0 ok, 1 a check found a problem), 2 error, 3 refused.
 * Unknown options are refused, so a mistyped safety flag never runs as if it had been absent.
 * @param {string} name
 * @param {{ flags?: string[], values?: string[] }} options besides --rehearse-local
 * @param {(ctx: RemoteContext) => Promise<number>} fn
 */
export async function runRemoteCommand(name, { flags = [], values = [] }, fn) {
  let redact = createRedactor();
  try {
    const { opts, rest } = parseArgs(process.argv.slice(2));
    const known = ["rehearse-local", ...flags];
    for (const [k, v] of Object.entries(opts)) {
      if (known.includes(k) ? v !== true : values.includes(k) ? typeof v !== "string" : true) {
        throw new RemoteConfigError(`unexpected option --${k}; allowed: ${[...known.map((f) => `--${f}`), ...values.map((f) => `--${f} <value>`)].join(", ")}`);
      }
    }
    if (rest.length > 0) throw new RemoteConfigError("unexpected argument");
    const rehearse = opts["rehearse-local"] === true;
    const env = loadRemoteEnv({ rehearse });
    redact = createRedactor(secretValues(env, rehearse));
    installOutputGuard(name, redact);
    const say = (/** @type {string} */ m) => console.log(`[${name}] ${m}`);
    const target = projectIdentity({ rehearse, env });
    say(rehearse ? "REHEARSAL against a local stand-in; .env.local is not read" : `target: Supabase ${target}`);
    say(`values from ${describeSources({ rehearse })}`);
    process.exitCode = await fn({ opts, env, rehearse, target, say });
  } catch (e) {
    console.error(`[${name}] ${e instanceof RefusedError ? "REFUSED: " : ""}${describeError(e, redact)}`);
    process.exitCode = e instanceof RefusedError ? 3 : 2;
  }
}

/** Everything the output filter must mask. @param {import("./remote-env.mjs").Env} env @param {boolean} rehearse */
function secretValues(env, rehearse) {
  const names = ["DATABASE_URL", "SUPABASE_URL", "SUPABASE_SECRET_KEY", "SUPABASE_PUBLISHABLE_KEY", "JWT_SECRET", "ACCOUNT_CODE_PEPPER", "ACCOUNT_CODE_PEPPER_PREVIOUS", "CRON_SECRET", "PREVIEW_CHECK_SECRET"];
  const out = names.map((n) => env[n]?.trim());
  try {
    out.push(...resolveRemoteDatabase({ rehearse, env }).secrets);
  } catch {
    // Reported by the command itself if it needs the database; mask at least the URL's parts.
    try {
      const u = new URL(env.DATABASE_URL ?? "");
      out.push(u.password, decodeURIComponent(u.password), u.hostname);
    } catch {
      /* not a URL: the raw value above is masked */
    }
  }
  return out;
}

/**
 * Opens the administrative connection (session mode on the real project).
 * @param {import("./remote-env.mjs").PgConfig} cfg
 * @returns {Promise<import("./db.mjs").Adapter>}
 */
export async function openRemote(cfg) {
  const { default: pg } = await import("pg");
  const client = new pg.Client({ ...cfg, application_name: "pemira-remote-admin", connectionTimeoutMillis: 15_000 });
  // A connection dropped while idle (the phrase prompt) must not crash the process; the next query reports it.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (e) {
    await client.end().catch(() => {});
    const code = /** @type {{ code?: string }} */ (e).code;
    if (code === "SELF_SIGNED_CERT_IN_CHAIN" || code === "UNABLE_TO_GET_ISSUER_CERT_LOCALLY" || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
      throw new RemoteConfigError("the server certificate could not be verified: set SUPABASE_DB_CA_FILE to the CA certificate downloaded from the dashboard (Database Settings, SSL Configuration)");
    }
    throw e;
  }
  return {
    engine: "postgres",
    raw: client,
    exec: async (sql) => {
      await client.query(sql);
    },
    query: async (sql, params) => (await client.query(sql, params)).rows,
    close: async () => {
      await client.end();
    },
  };
}

/**
 * Runs fn in one READ ONLY transaction that is always rolled back: the server refuses any write.
 * Nothing is SET at session level, since the pooler may hand the server connection to another client later.
 * @template T
 * @param {import("./db.mjs").Adapter} db @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function readOnly(db, fn) {
  await db.exec("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    return await fn();
  } finally {
    await db.exec("ROLLBACK").catch(() => {});
  }
}

/**
 * Asks for a phrase to be typed. On the real project it must come from a terminal, so no pipe or script answers.
 * @param {string} phrase @param {boolean} rehearse @param {string} target the project's identity, shown in the prompt
 */
export async function askPhrase(phrase, rehearse, target) {
  if (!rehearse && !process.stdin.isTTY) throw new RefusedError("the confirmation phrase must be typed in a terminal");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    /** @type {Promise<string>} */
    const closed = new Promise((resolve) => rl.once("close", () => resolve("")));
    return await Promise.race([rl.question(`Target: ${target}. Type "${phrase}" to continue: `), closed]);
  } finally {
    rl.close();
  }
}
