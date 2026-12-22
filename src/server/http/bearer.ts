import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { unauthorized } from "./errors";

export const MIN_BEARER_SECRET = 32;

const digest = (s: string) => createHash("sha256").update(s).digest();

/** Whether the request carries `Authorization: Bearer <secret>`, compared in constant time. */
export function hasBearer(req: Request, secret: string): boolean {
  return timingSafeEqual(digest(req.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`));
}

/** 401 unless the request carries `secret`; also when there is no secret, or one that is too short to be one. */
export function assertBearer(req: Request, secret: string | undefined): void {
  if (typeof secret !== "string" || secret.length < MIN_BEARER_SECRET || !hasBearer(req, secret)) throw unauthorized();
}
