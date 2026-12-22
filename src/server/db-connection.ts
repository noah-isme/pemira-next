import "server-only";
import pg, { type PoolConfig } from "pg";
import { collectDatabaseHosts, isLocalHost } from "./local-hosts.cjs";
import { SUPABASE_CA } from "./supabase-ca";

/**
 * How the pool connects to DATABASE_URL.
 *
 * Only a local host (PGlite, Docker; the rule of the db commands, ./local-hosts.cjs) gets the connection string as it is.
 * Every other host gets verified TLS, the chain against Supabase's own CA and nothing else, and the host name, or is
 * refused; so a mistyped or disguised host never gets an unencrypted connection. node-postgres lets a connection string
 * override every other option (`?sslmode=no-verify` or `?sslmode=disable` beats an `ssl` object, `?host=` beats the URL's
 * host), so for these hosts the string is taken apart here and never handed to it.
 */
export class DatabaseUrlError extends Error {
  /** Names parameters, never a value. */
  constructor(message: string) {
    super(`DATABASE_URL ${message}`);
    this.name = "DatabaseUrlError";
  }
}

/** What a remote URL may carry. `sslmode` and `sslrootcert` have no effect: verification is always full, the CA the embedded one. */
const PARAMETERS = new Set(["sslmode", "sslrootcert", "application_name", "pgbouncer"]);
const WEAK_SSLMODES = new Set(["disable", "allow", "no-verify"]);
/** Plain ASCII: no percent-encoding, and no character that name resolution would turn into a dot. */
const HOST_NAME = /^[a-z0-9.-]+$/i;

export type Connection = Pick<PoolConfig, "connectionString" | "host" | "port" | "user" | "password" | "database" | "ssl">;

export function databaseConnection(databaseUrl: string): Connection {
  if (isLocalOnly(databaseUrl)) return { connectionString: databaseUrl };
  let u: URL;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new DatabaseUrlError("is not a valid URL (is the password percent-encoded?)");
  }
  const refused = [...new Set(u.searchParams.keys())].filter((k) => !PARAMETERS.has(k));
  if (refused.length > 0) throw new DatabaseUrlError(`has a parameter that is not allowed for a remote host (allowed: ${[...PARAMETERS].join(", ")})`);
  if (u.searchParams.getAll("sslmode").some((m) => WEAK_SSLMODES.has(m))) throw new DatabaseUrlError("asks for a connection without verified TLS; use sslmode=verify-full");
  if (!HOST_NAME.test(u.hostname)) throw new DatabaseUrlError("does not name a host in plain letters");
  if (isLocalHost(u.hostname.toLowerCase())) throw new DatabaseUrlError("names a local host, but PGHOST or PGHOSTADDR a remote one");
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    user: decode(u.username),
    password: decode(u.password),
    database: decode(u.pathname.slice(1)) || "postgres",
    // rejectUnauthorized is stated because NODE_TLS_REJECT_UNAUTHORIZED could change its default. The host name is
    // checked by Node's default checkServerIdentity.
    ssl: { ca: SUPABASE_CA, rejectUnauthorized: true },
  };
}

/** Every host the string or the environment names is local, and so is the one node-postgres itself makes of them. */
function isLocalOnly(databaseUrl: string): boolean {
  if (!collectDatabaseHosts({ url: databaseUrl }).every((r) => isLocalHost(r.host))) return false;
  try {
    return isLocalHost(new pg.Client({ connectionString: databaseUrl }).host.toLowerCase());
  } catch {
    return false;
  }
}

function decode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    throw new DatabaseUrlError("has an invalid percent-encoding");
  }
}
