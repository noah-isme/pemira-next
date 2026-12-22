/**
 * The free plans' monthly limits, read on 2026-12-22 in
 *   https://vercel.com/docs/plans/hobby (page last updated 2026-11-12)
 *   https://supabase.com/docs/guides/platform/billing-on-supabase
 *   https://supabase.com/docs/guides/platform/manage-your-usage/egress
 *   https://supabase.com/docs/guides/platform/compute-and-disk
 * Read them again before relying on this table for an election later than early 2027.
 */
export const QUOTAS = {
  requests: { name: "Vercel CDN requests", limit: 1_000_000, unit: "" },
  invocations: { name: "Vercel function invocations", limit: 1_000_000, unit: "" },
  transfer: { name: "Vercel fast data transfer", limit: 100, unit: "GB" },
  origin: { name: "Vercel fast origin transfer", limit: 10, unit: "GB" },
  cpu: { name: "Vercel active CPU", limit: 4, unit: "h" },
  memory: { name: "Vercel provisioned memory", limit: 360, unit: "GB-h" },
  egress: { name: "Supabase egress (uncached)", limit: 5, unit: "GB" },
  cachedEgress: { name: "Supabase cached egress", limit: 5, unit: "GB" },
  database: { name: "Supabase database size", limit: 500, unit: "MB" },
  storage: { name: "Supabase Storage size", limit: 1000, unit: "MB" },
} as const;
export type Quota = keyof typeof QUOTAS;
export const HALF = 0.5;
