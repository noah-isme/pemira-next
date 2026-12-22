import "server-only";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getServerEnv } from "@/env/server";

/**
 * Refresh tokens (plan "Sessions"): `<session id>.<secret>.<tag>`, opaque to the client, carried only in the
 * `pemira_refresh` cookie and stored only as a SHA-256 digest (`user_sessions.refresh_token_hash`).
 *
 * - `secret` is 32 random bytes for the first token of a session. Its successor is an HMAC of it, so two tabs
 *   that refresh with the same token at the same time (or a client whose response was lost) get the *same*
 *   next token inside the grace window, whatever order the two responses reach the browser in. Only the server
 *   can compute the successor.
 * - `tag` is an HMAC over session id and secret: a token that carries a valid one was issued by this server.
 *   That is what makes a replay recognisable however many rotations ago the token was replaced (the row
 *   remembers only one predecessor), while a made-up token can never revoke anybody's sessions.
 *
 * The HMAC key is derived from JWT_SECRET under its own label, so changing JWT_SECRET ends every session.
 */
export type RefreshToken = { sessionId: number; secret: string; token: string };

const LABEL = "pemira/refresh-token/v1";
const TOKEN_RE = /^([1-9]\d{0,15})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

const mac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const key = () => mac(getServerEnv().JWT_SECRET, LABEL);

function build(sessionId: number, secret: string): RefreshToken {
  if (!Number.isSafeInteger(sessionId) || sessionId < 1) throw new TypeError("session id must be a positive integer");
  const tag = mac(key(), `tag:${sessionId}:${secret}`).toString("base64url");
  return { sessionId, secret, token: `${sessionId}.${secret}.${tag}` };
}

/** The first token of a session. */
export const issueRefreshToken = (sessionId: number): RefreshToken => build(sessionId, randomBytes(32).toString("base64url"));

/** The token that replaces `t`: always the same one for the same `t`. */
export const successorOf = (t: RefreshToken): RefreshToken =>
  build(t.sessionId, mac(key(), `next:${t.sessionId}:${t.secret}`).toString("base64url"));

/** The parsed token if this server issued it (valid tag), else null. Says nothing about the session's state. */
export function parseRefreshToken(raw: string | null): RefreshToken | null {
  const m = raw ? TOKEN_RE.exec(raw) : null;
  if (!m) return null;
  const sessionId = Number(m[1]);
  if (!Number.isSafeInteger(sessionId)) return null;
  const genuine = build(sessionId, m[2]);
  return timingSafeEqual(Buffer.from(genuine.token), Buffer.from(m[0])) ? genuine : null;
}

/** What `user_sessions` stores: SHA-256, hex. The token carries 256 random bits, so no salt or slow hash is needed. */
export const refreshTokenDigest = (t: RefreshToken): string => createHash("sha256").update(t.token).digest("hex");
