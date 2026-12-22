/**
 * Who the sweep calls as: anonymous and every role of the target seed (tests/contract/seed/target.ts), signed in
 * through `POST /api/v1/auth/login` with the fixture password (plan step 15), so every request carries the
 * cookies the app itself issued.
 */
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { parseSetCookies } from "../../contract/lib/transport";
import { dispatch } from "../support/dispatch";

export const ROLES = ["ANONYMOUS", "STUDENT", "LECTURER", "STAFF", "TPS_OPERATOR", "ADMIN", "SUPER_ADMIN"] as const;
export type SweepRole = (typeof ROLES)[number];
export type Credentials = Record<string, string>;

/** Sign in as a seeded role; the headers its requests carry (none for ANONYMOUS). */
export async function signInAs(role: SweepRole): Promise<Credentials> {
  if (role === "ANONYMOUS") return {};
  const res = await dispatch("http://localhost/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://localhost" },
    body: JSON.stringify({ username: TARGET_SEED.accounts[role].username, password: FIXTURE_PASSWORD }),
  });
  if (res.status !== 200) throw new Error(`sweep sign-in as ${role}: ${res.status} ${await res.text()}`);
  const jar = parseSetCookies(res.headers.getSetCookie());
  return { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") };
}

export async function signInAll(): Promise<Record<SweepRole, Credentials>> {
  const out = {} as Record<SweepRole, Credentials>;
  for (const role of ROLES) out[role] = await signInAs(role);
  return out;
}
