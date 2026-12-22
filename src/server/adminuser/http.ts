import "server-only";
import { badRequest } from "../http/errors";
import { bool, int, str, type Body } from "../election/admin-http";
import { parsePositiveId } from "../params";
import type { Links, UserPatch } from "./index";

export function userId(v: string | string[] | undefined): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest("VALIDATION_ERROR", "ID tidak valid");
  return id;
}

function links(body: Body): Links {
  const out: Links = {};
  for (const k of ["voter_id", "tps_id", "lecturer_id", "staff_id"] as const) {
    const v = int(body, k);
    if (v !== null) out[k] = v;
  }
  return out;
}

export function createInput(body: Body) {
  const text = (k: string) => (str(body, k) ?? "").trim();
  return {
    ...links(body),
    username: text("username"),
    email: text("email"),
    full_name: text("full_name"),
    role: (str(body, "role") ?? "").toUpperCase(),
    password: str(body, "password") ?? "",
    is_active: bool(body, "is_active") ?? true,
  };
}

export function updateInput(body: Body): UserPatch {
  const out: UserPatch = links(body);
  const email = str(body, "email");
  if (email !== null) out.email = email;
  const name = str(body, "full_name");
  if (name !== null) out.full_name = name;
  const role = str(body, "role");
  if (role !== null) out.role = role.toUpperCase();
  const active = bool(body, "is_active");
  if (active !== null) out.is_active = active;
  return out;
}
