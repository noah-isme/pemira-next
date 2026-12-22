import { describe, expect, test } from "vitest";
import { checkSource, findSessionTokens } from "./check-session-tokens.mjs";

const what = (rel: string, src: string) => checkSource(rel, src).map((f: { what: string }) => f.what);

describe("check:tokens", () => {
  test("the repository passes no session token around", () => {
    expect(findSessionTokens()).toEqual([]);
  });

  test.each([
    ["a parameter", "export const f = async (token: string, id: number) => id", 'token parameter "token"'],
    ["an optional parameter", "function f(authToken?: string) {}", 'token parameter "authToken"'],
    ["a destructured parameter", "const f = ({ token: t }: Options) => t", 'token parameter "token"'],
    ["an option in the parameter's type", "const f = (options?: { signal?: AbortSignal; token?: string }) => options", 'token parameter "token"'],
    ["an option of the wrapper", "apiFetch('/x', { method: 'POST', token })", 'token option "token"'],
    ["a header", "const h = { Authorization: `Bearer ${x}` }", "Authorization"],
    ["a header in a string, lower case", "headers.set('authorization', x)", "Authorization"],
    ["a token read from a response", "save(response.access_token)", 'session token "access_token"'],
    ["the old storage", "localStorage.getItem('adminAuth')", 'storage key "adminAuth"'],
  ])("it finds %s", (_, src, expected) => {
    expect(what("src/services/x.ts", src)).toContain(expected);
  });

  test("comments and the tokens of receipts and QR codes are not session tokens", () => {
    const src = `// Authorization: Bearer token
      export type Receipt = { token: string };
      const r: Receipt = { token: makeReceipt() };
      const g = (qrToken: string) => qrToken;`;
    expect(what("src/views/X.tsx", src)).toEqual([]);
  });

  test("server code may handle tokens but not read the header; the wrapper is the one exception in the client", () => {
    expect(what("src/server/auth/x.ts", "export const verify = (token: string) => token")).toEqual([]);
    expect(what("src/server/auth/x.ts", "req.headers.get('authorization')")).toEqual(["Authorization"]);
    expect(what("src/utils/apiClient.ts", "headers.Authorization = 'x'")).toEqual([]);
  });
});
