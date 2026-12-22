import { parseClientEnv, type ClientEnv } from "./schema";

// NEXT_PUBLIC_* must be referenced as literal `process.env.NEXT_PUBLIC_X` so Next inlines them at build time.
export function getClientEnv(): ClientEnv {
  return parseClientEnv({
    NEXT_PUBLIC_ELECTION_ID: process.env.NEXT_PUBLIC_ELECTION_ID,
    NEXT_PUBLIC_FALLBACK_VOTING_START: process.env.NEXT_PUBLIC_FALLBACK_VOTING_START,
  });
}
