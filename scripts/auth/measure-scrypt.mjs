#!/usr/bin/env node
/**
 * Plan step 14: measure scrypt for each setting on OWASP's list (Password Storage Cheat Sheet) and apply the
 * selection rule of the plan ("Password hashing"). Run it in a container limited to one CPU, the way a Vercel
 * function sees the machine:
 *
 *   docker run --rm --cpus=1 --memory=2g -v "$PWD":/app:ro -w /app node:24 node scripts/auth/measure-scrypt.mjs
 *
 * (or the host's Node mounted into any glibc image; see docs/auth-hashing.md). Prints JSON.
 * Env: VOTERS (assumed electorate, default 10000), HASHES_PER_VOTER (default 4: one activation, three
 * sign-ins), MONTHLY_CPU_SECONDS (Hobby: 4 h = 14400), BUDGET_SHARE (0.25), RUNS (default 8).
 */
import { randomBytes, scrypt } from "node:crypto";
import os from "node:os";

// OWASP Password Storage Cheat Sheet, scrypt: equally strong settings, strongest (most memory) first.
const OWASP = [
  { ln: 17, r: 8, p: 1 },
  { ln: 16, r: 8, p: 2 },
  { ln: 15, r: 8, p: 3 },
  { ln: 14, r: 8, p: 5 },
  { ln: 13, r: 8, p: 10 },
];
// Fallback when no OWASP setting fits (docs/auth-hashing.md): OWASP's r=8, p=1 family with a smaller N, the
// largest N that fits wins. Measured for the record; chosen only if the list above yields nothing.
const FALLBACK = [
  { ln: 16, r: 8, p: 1 },
  { ln: 15, r: 8, p: 1 },
  { ln: 14, r: 8, p: 1 },
];
const VOTERS = Number(process.env.VOTERS ?? 10_000);
const HASHES_PER_VOTER = Number(process.env.HASHES_PER_VOTER ?? 4);
const MONTHLY_CPU_SECONDS = Number(process.env.MONTHLY_CPU_SECONDS ?? 4 * 3600);
const BUDGET_SHARE = Number(process.env.BUDGET_SHARE ?? 0.25);
const RUNS = Number(process.env.RUNS ?? 8);

const maxmemFor = (p) => 2 * 128 * 2 ** p.ln * p.r;
const derive = (p) =>
  new Promise((res, rej) =>
    scrypt("correct horse battery staple", randomBytes(16), 32, { N: 2 ** p.ln, r: p.r, p: p.p, maxmem: maxmemFor(p) }, (e, k) => (e ? rej(e) : res(k))),
  );
const cpuMs = (u) => (u.user + u.system) / 1000;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

const results = [];
for (const p of [...OWASP.map((x) => ({ ...x, owasp: true })), ...FALLBACK.map((x) => ({ ...x, owasp: false }))]) {
  await derive(p); // warm-up
  const cpu = [];
  const wall = [];
  for (let i = 0; i < RUNS; i++) {
    const c0 = process.cpuUsage();
    const t0 = performance.now();
    await derive(p);
    wall.push(performance.now() - t0);
    cpu.push(cpuMs(process.cpuUsage(c0)));
  }
  const cpuPerHashMs = median(cpu);
  const monthlyCpuSeconds = (VOTERS * HASHES_PER_VOTER * cpuPerHashMs) / 1000;
  results.push({
    params: `N=2^${p.ln}, r=${p.r}, p=${p.p}`,
    ...p,
    memoryMiB: (128 * 2 ** p.ln * p.r) / 2 ** 20,
    maxmemMiB: maxmemFor(p) / 2 ** 20,
    cpuPerHashMs: Math.round(cpuPerHashMs * 10) / 10,
    wallPerHashMs: Math.round(median(wall) * 10) / 10,
    projectedMonthlyCpuSeconds: Math.round(monthlyCpuSeconds),
    shareOfMonthlyCpu: Math.round((monthlyCpuSeconds / MONTHLY_CPU_SECONDS) * 1000) / 1000,
    withinRule: monthlyCpuSeconds <= BUDGET_SHARE * MONTHLY_CPU_SECONDS,
  });
}
const chosen = results.find((r) => r.owasp && r.withinRule) ?? results.find((r) => !r.owasp && r.withinRule) ?? null;
console.log(
  JSON.stringify(
    {
      node: process.version,
      availableParallelism: os.availableParallelism(),
      cpuModel: os.cpus()[0]?.model,
      assumptions: { VOTERS, HASHES_PER_VOTER, MONTHLY_CPU_SECONDS, BUDGET_SHARE, RUNS },
      results,
      chosen: chosen ? `${chosen.params}${chosen.owasp ? "" : " (fallback: no OWASP setting fits the rule)"}` : "nothing fits the rule",
    },
    null,
    2,
  ),
);
