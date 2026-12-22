import { createHmac, randomBytes } from "node:crypto";
import { seeded, shuffled } from "../../../tests/secrecy/lib/score";

/**
 * The made-up election: who is on the roll, who votes for whom, where and how. The people and their choices follow from
 * the seed alone. Passwords, idempotency keys and the slug come from a secret made at `prepare`, so nobody who reads this
 * file can sign in to the preview.
 */
export const ELECTION_NAME = "GLADI BERSIH Pemilihan Uji (bukan pemilu sungguhan)";
export const NIM = /^UJI-\d{4}$/;

export type StationKey = "A" | "B" | "C";
/** What happens at the station (docs/tps-flow.md 2.4). */
export type VisitKind =
  | "scan" // the voter scans the poster, the operator approves
  | "operator-scan" // the operator scans the voter's QR
  | "manual" // the operator types the identifier
  | "rejected-first" // rejected, scans again, approved
  | "cancelled-first" // the voter cancels at another station, then comes here
  | "withdrawn-first" // the operator takes the approval back, then approves again
  | "no-code-yet"; // on the roll only since today: the committee issues a code at the station
export type Voter = {
  n: number;
  nim: string;
  name: string;
  type: "STUDENT" | "LECTURER" | "STAFF";
  faculty: string;
  program: string;
  cohort: number | null;
  /** 1 to 3; null for somebody who does not vote. */
  candidate: number | null;
  channel: "ONLINE" | StationKey | null;
  visit: VisitKind | null;
  /** Online voters of the second wave vote during `load`; `run` sends what is left before closing. */
  wave: "first" | "load" | null;
  /** What becomes of those who do not vote. */
  absent: "no-activation" | "signed-in-only" | "pending-at-close" | "approved-at-close" | "blacklisted" | null;
  /** Checks in at a station first and then votes online. */
  switches: boolean;
  /** Added by the form after the import and the issue of codes. */
  late: boolean;
};
export type Station = { key: StationKey; code: string; name: string; location: string };
export type Candidate = { number: number; name: string; tagline: string; vision: string; missions: string[] };
export type Plan = { version: 1; seed: number; secret: string; slug: string; madeAt: string; voters: Voter[]; stations: Station[]; candidates: Candidate[] };

export const ROLL_SIZE = 200;
/** Votes per place and candidate. Behind the winner of each published group the others are equal, as the scoring needs (score.ts). */
export const VOTES: Record<"ONLINE" | StationKey, [number, number, number]> = {
  ONLINE: [34, 44, 34],
  A: [18, 13, 13],
  B: [10, 7, 7],
  C: [1, 1, 1], // under five: must not be published by itself
};
const LOAD_WAVE = 60;
const VISITS: Record<StationKey, VisitKind[]> = {
  A: ["operator-scan", "operator-scan", "operator-scan", "manual", "manual", "rejected-first", "cancelled-first", "withdrawn-first", "no-code-yet"],
  B: ["operator-scan", "operator-scan", "manual", "rejected-first", "cancelled-first", "withdrawn-first", "no-code-yet"],
  C: ["operator-scan", "manual"],
};
const ABSENT: NonNullable<Voter["absent"]>[] = [
  "pending-at-close", "pending-at-close", "approved-at-close", "approved-at-close", "blacklisted", ...Array<"signed-in-only">(4).fill("signed-in-only"),
];
const FACULTIES: { name: string; programs: string[]; share: number }[] = [
  { name: "Fakultas Uji Alfa", programs: ["Prodi Uji Alfa Satu", "Prodi Uji Alfa Dua"], share: 80 },
  { name: "Fakultas Uji Beta", programs: ["Prodi Uji Beta Satu"], share: 62 },
  { name: "Fakultas Uji Gama", programs: ["Prodi Uji Gama Satu"], share: 55 },
  { name: "Fakultas Uji Mini", programs: ["Prodi Uji Mini"], share: 3 }, // a group under five
];
const COHORTS = [2021, 2022, 2023, 2024, 2025];

export function makeVoters(seed: number): Voter[] {
  const random = seeded(seed);
  type Slot = Pick<Voter, "candidate" | "channel" | "visit" | "wave" | "absent" | "switches" | "late">;
  const slots: Slot[] = [];
  for (const place of ["ONLINE", "A", "B", "C"] as const) {
    const choices = shuffled(VOTES[place].flatMap((n, i) => Array<number>(n).fill(i + 1)), random);
    choices.forEach((candidate, i) => {
      const visit = place === "ONLINE" ? null : (VISITS[place][i] ?? "scan");
      slots.push({
        candidate, channel: place, visit, absent: null, late: visit === "no-code-yet",
        wave: place === "ONLINE" ? (i < LOAD_WAVE ? "load" : "first") : null,
        switches: place === "ONLINE" && i >= LOAD_WAVE && i < LOAD_WAVE + 2,
      });
    });
  }
  while (slots.length < ROLL_SIZE) {
    const absent = ABSENT[slots.length - VOTERS_WHO_VOTE] ?? "no-activation";
    slots.push({ candidate: null, channel: null, visit: null, wave: null, absent, switches: false, late: false });
  }
  const mixed = shuffled(slots, random);
  const faculties = shuffled(FACULTIES.flatMap((f) => Array.from({ length: f.share }, (_, i) => ({ faculty: f.name, program: f.programs[i % f.programs.length] }))), random);
  const label = { STUDENT: "Pemilih", LECTURER: "Dosen", STAFF: "Staf" } as const;
  return mixed.map((slot, i) => {
    const n = i + 1;
    const type = n % 11 === 0 ? "LECTURER" : n % 17 === 0 ? "STAFF" : "STUDENT";
    const no = String(n).padStart(4, "0");
    return { n, nim: `UJI-${no}`, name: `${label[type]} Uji ${no}`, type, ...faculties[i], cohort: type === "STUDENT" ? COHORTS[Math.floor(random() * COHORTS.length)] : null, ...slot };
  });
}
export const VOTERS_WHO_VOTE = Object.values(VOTES).flat().reduce((a, b) => a + b, 0);

export function makePlan(seed: number): Plan {
  return {
    version: 1,
    seed,
    secret: randomBytes(32).toString("base64url"),
    slug: `gladi-bersih-${randomBytes(4).toString("hex")}`,
    madeAt: new Date().toISOString(),
    voters: makeVoters(seed),
    stations: (["A", "B", "C"] as const).map((key, i) => ({
      key, code: `UJI-${key}`, name: `TPS Uji ${["Satu", "Dua", "Tiga (sangat kecil)"][i]}`, location: `Ruang Uji ${i + 1}`,
    })),
    candidates: ["Satu", "Dua", "Tiga"].map((w, i) => ({
      number: i + 1, name: `Calon Uji ${w}`, tagline: `Slogan uji nomor ${i + 1}`, vision: `Visi contoh untuk gladi bersih, calon uji ${w.toLowerCase()}.`,
      missions: ["Misi contoh pertama", "Misi contoh kedua", "Misi contoh ketiga"],
    })),
  };
}

const derived = (plan: Pick<Plan, "secret">, what: string) => createHmac("sha256", plan.secret).update(what).digest();
export const passwordOf = (plan: Pick<Plan, "secret">, username: string) => `Uji-${derived(plan, `password ${username}`).toString("base64url").slice(0, 20)}`;
/** A version 4 UUID that is the same each time it is asked for, so that a repeated run repeats the same request. */
export function keyOf(plan: Pick<Plan, "secret">, what: string): string {
  const b = Buffer.from(derived(plan, `key ${what}`).subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return b.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}
export const operatorOf = (key: StationKey) => `uji-petugas-${key.toLowerCase()}`;
/** Has to be activated and signed in. */
export const takesPart = (v: Voter) => v.absent !== "no-activation";

export function rollCsv(voters: readonly Voter[]): string {
  const rows = voters.map((v) => [v.nim, v.name, v.faculty, v.program, v.cohort ?? "", `${v.nim.toLowerCase()}@example.invalid`, "", v.type]);
  return [["nim", "name", "faculty", "study_program", "cohort_year", "email", "phone", "voter_type"], ...rows].map((r) => r.join(",")).join("\r\n") + "\r\n";
}
