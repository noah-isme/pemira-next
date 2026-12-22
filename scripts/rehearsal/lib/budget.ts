import fs from "node:fs";
import { writeJson } from "./files";

/** Everything the rehearsal may use, over all runs and passes that share a state directory. Not adjustable by an option. */
export const CEILINGS = { requests: 20_000, hashes: 2_000, bytes: 250_000_000 } as const;
export type Kind = keyof typeof CEILINGS;
export type Usage = Record<Kind, number>;

export class CeilingError extends Error {
  constructor(kind: Kind, used: number) {
    super(`ceiling reached: ${used} of ${CEILINGS[kind]} ${kind} used by all runs of this state directory; nothing more is sent`);
    this.name = "CeilingError";
  }
}

/** What is written ahead of use, so that a killed process has counted too much and never too little. */
const LEASE: Usage = { requests: 50, hashes: 5, bytes: 2_000_000 };

/**
 * The hard ceilings. `take` is called before anything is sent and `bytes` while an answer arrives; both throw at the
 * ceiling, and the caller must not send or must drop the connection.
 */
export class Budget {
  readonly used: Usage;
  private leased: Usage;

  constructor(private readonly file: string) {
    const stored = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Usage) : { requests: 0, hashes: 0, bytes: 0 };
    for (const k of Object.keys(CEILINGS) as Kind[]) {
      if (!Number.isSafeInteger(stored[k]) || stored[k] < 0) throw new Error(`${file} is damaged: ${k} is not a count`);
    }
    this.used = { ...stored };
    this.leased = { ...stored };
  }

  take(kind: Kind, n = 1): void {
    if (this.used[kind] + n > CEILINGS[kind]) throw new CeilingError(kind, this.used[kind]);
    this.used[kind] += n;
    if (this.used[kind] <= this.leased[kind]) return;
    this.leased = { ...this.leased, [kind]: Math.min(CEILINGS[kind], this.used[kind] + LEASE[kind]) };
    writeJson(this.file, this.leased);
  }

  /** A password check the server refused before hashing. */
  giveBackHash(): void {
    this.used.hashes--;
  }

  left(kind: Kind): number {
    return CEILINGS[kind] - this.used[kind];
  }

  /** The exact numbers, at the end of a command. */
  close(): void {
    this.leased = { ...this.used };
    writeJson(this.file, this.leased);
  }

  toString(): string {
    return (Object.keys(CEILINGS) as Kind[]).map((k) => `${this.used[k].toLocaleString("en")} of ${CEILINGS[k].toLocaleString("en")} ${k}`).join(", ");
  }
}
