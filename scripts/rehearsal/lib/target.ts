import { isLocalHost, normalizeHost } from "../../db/lib/local-hosts.mjs";
import { RefusedError } from "../../db/lib/remote-cli.mjs";

const PREFIX = "pemira-next-";
const SUFFIX = "-noah-leadgeeks.vercel.app";
/** Names of branch or custom aliases that would be the production deployment. */
const PRODUCTION = /^(?:git-)?(?:main|master|prod|production|live)$/;

/**
 * The origin the rehearsal may talk to. Remote: `https://pemira-next-<something>-noah-leadgeeks.vercel.app` and nothing
 * else. The something is required: `pemira-next-noah-leadgeeks.vercel.app`, which has the same beginning and end, is the
 * project's production address. With --rehearse-local: a local host and nothing else, so that the two kinds of target
 * can never be mixed with the other kind of database (scripts/db/lib/remote-env.mjs applies the same split).
 */
export function checkTarget(raw: string | undefined, local: boolean): string {
  if (!raw) throw new RefusedError("name the deployment with --target <url>");
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new RefusedError("--target is not a URL");
  }
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") throw new RefusedError("--target must be an origin only: no path, query or user");
  if (local) {
    if (u.protocol !== "http:" || !isLocalHost(normalizeHost(u.hostname))) throw new RefusedError("--rehearse-local needs --target to be http:// on a local host");
    return u.origin;
  }
  const host = u.hostname;
  if (u.protocol !== "https:" || u.port) throw new RefusedError("--target must be https:// on the default port");
  const middle = host.startsWith(PREFIX) && host.endsWith(SUFFIX) ? host.slice(PREFIX.length, -SUFFIX.length) : "";
  if (host.length <= PREFIX.length + SUFFIX.length || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(middle) || PRODUCTION.test(middle)) {
    throw new RefusedError(`--target is not a private preview: the host must be ${PREFIX}<deployment>${SUFFIX}, and not a production address`);
  }
  return u.origin;
}
