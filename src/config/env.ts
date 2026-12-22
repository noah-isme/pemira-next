// NEXT_PUBLIC_* values must be read as literal `process.env.NEXT_PUBLIC_X` so Next inlines them at build time.
const clean = (value: string | undefined): string | undefined => (value && value.trim() ? value : undefined)

// The API is always same-origin: `/api/v1` is served by Next Route Handlers.
// (Replaces VITE_API_BASE_URL / VITE_API_BASE_URL_LOCAL, which pointed the browser cross-origin.)
export const API_BASE_URL = '/api/v1'

const resolveElectionId = (): number => {
  const envId = clean(process.env.NEXT_PUBLIC_ELECTION_ID)
  return envId ? Number(envId) : 1
}

export const ACTIVE_ELECTION_ID = resolveElectionId()

export const FALLBACK_VOTING_START: string | undefined = clean(process.env.NEXT_PUBLIC_FALLBACK_VOTING_START)
