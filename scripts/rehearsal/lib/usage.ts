import { PANEL_POLL, PHONE_POLL } from "../../../src/config/polling";
import { invokes, type Sample } from "./metrics";
import type { Journal } from "./state";

/** What `rehearsal:load` writes into the journal, and what the report makes of all measurements. */
export type LoadStage = "pages" | "signin" | "session" | "station" | "public" | "panels";
export type LoadRecord = {
  id: number; voters: number; seconds: number; stages: LoadStage[]; units: Partial<Record<LoadStage, number>>;
  signIn: { tried: number; in: number; waiting: number; locked: number }; failures: number; serverConnections: number;
};
/** The number of the next load step. Steps that were killed have used theirs up. */
export const nextLoadId = (j: Pick<Journal, "under">) => 1 + Math.max(0, ...[...j.under("load:"), ...j.under("load-started:")].map(([id]) => Number(id)));
export type Weights = Record<string, { requests: number; bytes: number }>;

/** A cost: CDN requests, function invocations, bytes both ways, bytes between CDN and functions, and invocations per route. */
export type Cost = { requests: number; invocations: number; bytes: number; origin: number; wallMs: number; routes: Record<string, number> };
export const nothing = (): Cost => ({ requests: 0, invocations: 0, bytes: 0, origin: 0, wallMs: 0, routes: {} });

/** Route as Vercel's function list has it, without the method and with every parameter called `{id}`. */
export const functionOf = (route: string) => route.replace(/^[A-Z]+ /, "").replace(/\[[^\]]+\]|\{uuid\}/g, "{id}");

export function costOf(samples: readonly Sample[]): Cost {
  const c = nothing();
  for (const s of samples) {
    if (s.kind === "storage") continue;
    c.requests++;
    c.bytes += s.in + s.out;
    // The proxy is a function of its own in front of the page.
    const functions = [...(s.proxied ? ["proxy"] : []), ...(invokes(s) ? [functionOf(s.route)] : [])];
    c.invocations += functions.length;
    if (functions.length > 0) {
      c.origin += s.in + s.out;
      c.wallMs += s.ms;
    }
    for (const f of functions) c.routes[f] = (c.routes[f] ?? 0) + 1;
  }
  return c;
}
export function times(c: Cost, n: number): Cost {
  return {
    requests: c.requests * n, invocations: c.invocations * n, bytes: c.bytes * n, origin: c.origin * n, wallMs: c.wallMs * n,
    routes: Object.fromEntries(Object.entries(c.routes).map(([k, v]) => [k, v * n])),
  };
}
export function plus(...all: readonly Cost[]): Cost {
  const out = nothing();
  for (const c of all) {
    for (const k of ["requests", "invocations", "bytes", "origin", "wallMs"] as const) out[k] += c[k];
    for (const [r, n] of Object.entries(c.routes)) out.routes[r] = (out.routes[r] ?? 0) + n;
  }
  return out;
}

/** Status requests of a phone that waits this long for the operator (src/config/polling.ts). */
export const pollsWhileWaiting = (minutes: number) => Math.ceil(Math.min(minutes * 60_000, PHONE_POLL.fastForMs) / PHONE_POLL.fastMs) + Math.ceil(Math.max(0, minutes * 60_000 - PHONE_POLL.fastForMs) / PHONE_POLL.slowMs);
export const panelPollsPerHour = 3_600_000 / PANEL_POLL.busyMs;

/** Requests, invocations and bytes of one simulated person or device of a load step. */
export function perUnit(r: LoadRecord, samples: readonly Sample[]): string[][] {
  const names: [LoadStage, string][] = [
    ["signin", "sign-in"], ["session", "voter session (dashboard, ballot, vote)"], ["station", `phone polling for ${r.seconds} s`], ["panels", `panel polling for ${r.seconds} s`], ["public", "public visit (3 pages)"],
  ];
  const rows = names.flatMap(([stage, name]) => {
    const own = samples.filter((s) => s.stage === `load${r.id}:${stage}`);
    const n = r.units[stage] ?? 0;
    if (own.length === 0 || n === 0) return [];
    const c = times(costOf(own), 1 / n);
    return [[name, String(n), c.requests.toFixed(1), c.invocations.toFixed(1), (c.bytes / 1000).toFixed(1)]];
  });
  return [["per", "units", "requests", "invocations", "kB in and out"], ...rows];
}
