// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, test } from "vitest";
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken, verifyAccessToken } from "../auth/token";

const SECRET = "unit-test-only-jwt-secret-000000000000000";
const AT = new Date("2026-12-21T03:00:00Z");
const b64url = (v: string | Buffer) => Buffer.from(v).toString("base64url");
const decode = (t: string) => JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8"));
/** A token signed by hand, to build what jose itself refuses to produce. */
function handMade(header: object, payload: object, secret = SECRET, alg: "sha256" | "sha512" = "sha256") {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  return `${h}.${p}.${createHmac(alg, secret).update(`${h}.${p}`).digest("base64url")}`;
}
const base = { sub: 3, role: "STUDENT", sid: 11, iat: AT.getTime() / 1000, exp: AT.getTime() / 1000 + 900 };

describe("access tokens (jose, HS256, Go's claim names plus sid)", () => {
  test("claims: numeric sub, role, sid, iat, exp = iat + 15 min, Go's optional ids; header HS256/JWT", async () => {
    const t = await signAccessToken({ id: 5, role: "LECTURER", voterId: 3, lecturerId: 1, tpsId: null }, 42, { at: AT, secret: SECRET });
    const header = JSON.parse(Buffer.from(t.split(".")[0], "base64url").toString("utf8"));
    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    const c = decode(t);
    expect(c).toEqual({ sub: 5, role: "LECTURER", sid: 42, iat: AT.getTime() / 1000, exp: AT.getTime() / 1000 + ACCESS_TOKEN_TTL_SECONDS, voter_id: 3, lecturer_id: 1 });
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(900);
    expect(await verifyAccessToken(t, { at: AT, secret: SECRET })).toEqual({ ok: true, claims: c });
  });

  test("expired: reason expired once exp has passed (still valid one second before)", async () => {
    const t = await signAccessToken({ id: 3, role: "STUDENT" }, 1, { at: AT, secret: SECRET });
    expect((await verifyAccessToken(t, { at: new Date(AT.getTime() + 899_000), secret: SECRET })).ok).toBe(true);
    expect(await verifyAccessToken(t, { at: new Date(AT.getTime() + 901_000), secret: SECRET })).toEqual({ ok: false, reason: "expired" });
  });

  test("tampered payload, signature or secret: invalid; expired and tampered: invalid (signature first, as in Go)", async () => {
    const t = await signAccessToken({ id: 3, role: "STUDENT" }, 1, { at: AT, secret: SECRET });
    const [h, , s] = t.split(".");
    const forged = `${h}.${b64url(JSON.stringify({ ...decode(t), role: "SUPER_ADMIN" }))}.${s}`;
    expect(await verifyAccessToken(forged, { at: AT, secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
    expect(await verifyAccessToken(`${t.slice(0, -2)}xx`, { at: AT, secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
    expect(await verifyAccessToken(t, { at: AT, secret: `${SECRET}-other` })).toEqual({ ok: false, reason: "invalid" });
    expect(await verifyAccessToken(forged, { at: new Date(AT.getTime() + 3_600_000), secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
    for (const junk of ["", "not-a-valid-token", "a.b.c", "x".repeat(5000)]) expect((await verifyAccessToken(junk, { at: AT, secret: SECRET })).ok).toBe(false);
  });

  test("only HS256: alg none and HS512 with the same secret are refused", async () => {
    const none = `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${b64url(JSON.stringify(base))}.`;
    expect(await verifyAccessToken(none, { at: AT, secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
    const hs512 = handMade({ alg: "HS512", typ: "JWT" }, base, SECRET, "sha512");
    expect(await verifyAccessToken(hs512, { at: AT, secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
    expect((await verifyAccessToken(handMade({ alg: "HS256", typ: "JWT" }, base), { at: AT, secret: SECRET })).ok).toBe(true);
  });

  test("claim types are checked: a Go token without sid, a string sub, an unknown role, a non-integer id are invalid", async () => {
    const bad = [
      { ...base, sid: undefined },
      { ...base, sub: "3" },
      { ...base, role: "ROOT" },
      { ...base, voter_id: 1.5 },
      { ...base, tps_id: "1" },
      { ...base, sid: -1 },
    ];
    for (const p of bad) expect(await verifyAccessToken(handMade({ alg: "HS256", typ: "JWT" }, p), { at: AT, secret: SECRET })).toEqual({ ok: false, reason: "invalid" });
  });

  test("signing refuses ids that are not positive integers", async () => {
    await expect(signAccessToken({ id: 0, role: "ADMIN" }, 1, { secret: SECRET })).rejects.toThrow(TypeError);
    await expect(signAccessToken({ id: 1, role: "ADMIN" }, 1.5, { secret: SECRET })).rejects.toThrow(TypeError);
  });
});
