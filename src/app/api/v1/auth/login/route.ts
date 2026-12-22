import { sessionCookieHeaders } from "@/server/auth/cookies";
import { signIn } from "@/server/auth/session";
import { clientIp } from "@/server/auth/throttle";
import { ACCESS_TOKEN_TTL_SECONDS } from "@/server/auth/token";
import { badRequest, rawJson, route, unprocessable } from "@/server/http";

// Port of `POST /auth/login` (pemira-api/internal/auth/handler_auth.go Login) on cookies (DEV-S1): the tokens
// are only in the Set-Cookie headers, the body is `{ expires_in, user }`.
export const dynamic = "force-dynamic";

const MAX_USERNAME = 200;
const MAX_PASSWORD_BYTES = 1024; // the password module's limit

async function credentials(req: Request): Promise<{ username: string; password: string }> {
  const invalidBody = () => badRequest("VALIDATION_ERROR", "Body tidak valid.");
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw invalidBody();
  }
  body ??= {};
  if (typeof body !== "object" || Array.isArray(body)) throw invalidBody();
  const { username, password } = body as Record<string, unknown>;
  if ([username, password].some((v) => v !== undefined && v !== null && typeof v !== "string")) throw invalidBody();
  if (!username || !password) throw unprocessable("VALIDATION_ERROR", "username dan password wajib diisi.");
  const c = { username: username as string, password: password as string };
  if (c.username.length > MAX_USERNAME || c.username.includes("\u0000") || Buffer.byteLength(c.password, "utf8") > MAX_PASSWORD_BYTES) {
    throw unprocessable("VALIDATION_ERROR", "username atau password tidak valid.");
  }
  return c;
}

export const POST = route(async (req) => {
  const { user, cookies } = await signIn({
    ...(await credentials(req)),
    ip: clientIp(req),
    userAgent: req.headers.get("user-agent"),
  });
  return rawJson({ expires_in: ACCESS_TOKEN_TTL_SECONDS, user }, 200, sessionCookieHeaders(cookies));
});
