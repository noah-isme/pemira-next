// @vitest-environment node
import { describe, expect, test } from "vitest";
import { scryptSync } from "node:crypto";
import {
  DEFAULT_SCRYPT_PARAMS,
  encodeHash,
  hashConcurrency,
  hashPassword,
  maxmemFor,
  parseHash,
  PasswordHashFormatError,
  scryptComputations,
  setHashConcurrencyForTests,
  verifyPassword,
} from "../auth/password";

const FAST = { ln: 10, r: 8, p: 1 };

describe("scrypt password module", () => {
  test("hash encodes its parameters; verify accepts the password and refuses others", async () => {
    const h = await hashPassword("local-dev-only", FAST);
    expect(h).toMatch(/^\$scrypt\$ln=10,r=8,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(await verifyPassword("local-dev-only", h, FAST)).toEqual({ ok: true, needsRehash: false });
    expect((await verifyPassword("local-dev-onlY", h, FAST)).ok).toBe(false);
    expect((await verifyPassword("local-dev-only", h, DEFAULT_SCRYPT_PARAMS)).needsRehash).toBe(true);
  });
  test("two hashes of one password differ (random salt) and both verify", async () => {
    const [a, b] = await Promise.all([hashPassword("x", FAST), hashPassword("x", FAST)]);
    expect(a).not.toBe(b);
    expect((await verifyPassword("x", a, FAST)).ok && (await verifyPassword("x", b, FAST)).ok).toBe(true);
  });
  test("Unicode passwords are normalised (NFC) before hashing", async () => {
    const h = await hashPassword("caf\u00e9", FAST);
    expect((await verifyPassword("cafe\u0301", h, FAST)).ok).toBe(true);
  });
  test("the strongest OWASP setting (N=2^17, r=8: 128 MiB) does not hit the memory limit", async () => {
    const strong = { ln: 17, r: 8, p: 1 };
    expect(maxmemFor(strong)).toBeGreaterThan(128 * 2 ** 17 * 8);
    const h = await hashPassword("pw", strong);
    expect((await verifyPassword("pw", h, strong)).ok).toBe(true);
  }, 30_000);
  test("malformed or out-of-bounds stored hashes are refused before any work", async () => {
    const { salt, key } = parseHash(await hashPassword("pw", FAST));
    await expect(verifyPassword("pw", "$2a$12$abc", FAST)).rejects.toBeInstanceOf(PasswordHashFormatError);
    await expect(verifyPassword("pw", encodeHash({ ln: 30, r: 8, p: 1 }, salt, key), FAST)).rejects.toThrow(/ln=30 outside/);
    await expect(verifyPassword("pw", encodeHash({ ln: 14, r: 8, p: 99 }, salt, key), FAST)).rejects.toThrow(/p=99 outside/);
  });
  test("empty and oversized passwords are refused", async () => {
    await expect(hashPassword("", FAST)).rejects.toThrow(TypeError);
    await expect(hashPassword("a".repeat(1025), FAST)).rejects.toThrow(RangeError);
  });

  test("step 14 parameters: N=2^15, r=8, p=1; Node's default maxmem refuses them, ours does not", async () => {
    expect(DEFAULT_SCRYPT_PARAMS).toEqual({ ln: 15, r: 8, p: 1 });
    expect(() => scryptSync("pw", "0123456789abcdef", 32, { N: 2 ** 15, r: 8, p: 1 })).toThrow(/memory limit/);
    const h = await hashPassword("pw");
    expect(h.startsWith("$scrypt$ln=15,r=8,p=1$")).toBe(true);
    expect(await verifyPassword("pw", h)).toEqual({ ok: true, needsRehash: false });
  }, 30_000);
  test("instrumentation counts every derivation; at most hashConcurrency() run at once, FIFO", async () => {
    setHashConcurrencyForTests(2);
    try {
      expect(hashConcurrency()).toBe(2);
      const before = scryptComputations();
      const h = await hashPassword("pw", FAST);
      expect(scryptComputations() - before).toBe(1);
      // While one batch runs the counter can never be ahead of finished + limit.
      let finished = 0;
      let maxInFlight = 0;
      const start = scryptComputations();
      await Promise.all(
        Array.from({ length: 12 }, () =>
          verifyPassword("pw", h, FAST).then(() => {
            finished++;
          }),
        ).concat([
          (async () => {
            for (let i = 0; i < 200 && finished < 12; i++) {
              maxInFlight = Math.max(maxInFlight, scryptComputations() - start - finished);
              await new Promise((r) => setImmediate(r));
            }
          })(),
        ]),
      );
      expect(scryptComputations() - start).toBe(12);
      expect(maxInFlight).toBeLessThanOrEqual(2);
      expect(maxInFlight).toBeGreaterThanOrEqual(1);
    } finally {
      setHashConcurrencyForTests(undefined);
    }
  });
});
