import { expect, type APIRequestContext, type Page } from "@playwright/test";
import zlib from "node:zlib";
import { ACCOUNT_HEADER } from "../../../src/config/access";
import { accountOfCookies } from "../../contract/lib/transport";
import { FIXTURE_PASSWORD, TARGET_SEED } from "../../contract/seed/target";
import { urls } from "./stack-next";

export { sql } from "./stack-next";

/** Accounts of the target seed (tests/contract/seed/target.ts); every password is its local-only fixture. */
export const PASSWORD = FIXTURE_PASSWORD;
export const accounts = {
  admin: TARGET_SEED.accounts.ADMIN.username,
  operator: TARGET_SEED.accounts.TPS_OPERATOR.username,
  voterOnline: TARGET_SEED.accounts.STUDENT.username, // voter id 1, ONLINE
  voterTps: "2000000002", // voter id 2, TPS at tps 1
  lecturer: TARGET_SEED.accounts.LECTURER.username, // voter id 3, ONLINE
  voterExtra: "2000000004", // voter id 4
} as const;

export const ELECTION_ID = 1;
export const TPS_ID = 1;

/** Voter login through the UI. Lands on /dashboard. */
export async function loginVoter(page: Page, username: string, password = PASSWORD) {
  await page.goto("/login");
  await page.locator('input[name="username"]').fill(username);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Masuk untuk Memilih" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
}

/** Fills in and submits the form of /admin/login, wherever that leads. */
export async function submitAdminLogin(page: Page, username: string, password = PASSWORD) {
  await page.goto("/admin/login");
  await page.locator('input[autocomplete="username"]').fill(username);
  await page.locator('input[autocomplete="current-password"]').fill(password);
  await page.getByRole("button", { name: "Masuk", exact: true }).click();
}

/** Admin / TPS operator login through the UI. An admin lands on /admin, an operator on /tps-panel. */
export async function loginAdmin(page: Page, username: string = accounts.admin, password = PASSWORD) {
  await submitAdminLogin(page, username, password);
  await expect(page).toHaveURL((u) => u.pathname === (username === accounts.operator ? "/tps-panel" : "/admin"));
}

/** Client-side navigation inside the already loaded app (no page request). */
export async function goInApp(page: Page, path: string) {
  const link = page.locator(`a[href="${path}"]`).first();
  if (await link.count()) {
    await link.click();
  } else {
    await page.evaluate((p) => {
      const w = window as unknown as { next?: { router?: { push: (to: string) => void } } };
      if (!w.next?.router) throw new Error("window.next.router missing; cannot navigate in-app");
      w.next.router.push(p);
    }, path);
  }
  await expect(page).toHaveURL((u) => u.pathname + u.search === path);
}

/** What a browser sends on every non-GET request; an APIRequestContext does not (403 ORIGIN_NOT_ALLOWED without it). */
export const ORIGIN = { origin: urls.next };

/**
 * What the app's client adds on top: the account of its page (register DEV-S8), here the one signed in in `request`, if any.
 * A write without it is refused with 409 ACCOUNT_MISMATCH.
 */
export async function asAccount(request: APIRequestContext): Promise<Record<string, string>> {
  const { cookies } = await request.storageState();
  const account = accountOfCookies(cookies.map((c) => `${c.name}=${c.value}`).join("; "));
  return account === null ? ORIGIN : { ...ORIGIN, [ACCOUNT_HEADER]: account };
}

/** API sign-in: the session cookies stay in the request context (its `Secure` cookies are sent to 127.0.0.1). */
export async function apiLogin(request: APIRequestContext, username: string, password = PASSWORD): Promise<void> {
  const res = await request.post("/api/v1/auth/login", { headers: ORIGIN, data: { username, password } });
  expect(res.status(), `login ${username}`).toBe(200);
}

/** Objects the Supabase Storage stand-in received (candidate photos, signatures). */
export async function storedObjects(): Promise<{ path: string; bytes: number; contentType: string }[]> {
  const res = await fetch(`${urls.storage}/__uploads`);
  return (await res.json()) as { path: string; bytes: number; contentType: string }[];
}

function crc32(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A valid solid-colour PNG (no fixture file to commit). */
export function makePng(width = 64, height = 64, rgb: [number, number, number] = [30, 120, 200]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
