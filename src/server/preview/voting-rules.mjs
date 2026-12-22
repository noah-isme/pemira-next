// The rule shared by db:reset:remote and test:pooler (through scripts/db/lib/voting-guard.mjs) and the
// preview checks route: nothing happens while any vote row exists or any election has voting open.
// Plain JavaScript without "server-only", because plain Node scripts load it as well.
//
// "Open" covers more than status VOTING_OPEN: the app opens voting lazily on the next read, so an election whose
// voting window has begun and which that read would open counts too (src/server/election/phase.ts, lazyTransition).

/** Same list as AUTO_OPEN_FROM in src/server/election/phase.ts (compared by a test). */
export const AUTO_OPEN_STATUSES = ["DRAFT", "REGISTRATION", "CAMPAIGN", "QUIET_PERIOD", "VERIFICATION"];

/** @typedef {{ query: (sql: string, params?: unknown[]) => Promise<Record<string, any>[]> }} Queryable */

/**
 * Call inside a transaction: row_security=off is set for it, so a role that row-level security applies to gets
 * an error instead of a silent zero.
 * @param {Queryable} db
 * @returns {Promise<{ votes: number, openElections: number }>}
 */
export async function readVotingState(db) {
  await db.query("SELECT set_config('row_security', 'off', true)");
  const [has] = await db.query("SELECT to_regclass('public.votes') IS NOT NULL AS votes, to_regclass('public.elections') IS NOT NULL AS elections");
  const votes = has.votes ? Number((await db.query("SELECT count(*) AS n FROM public.votes"))[0].n) : 0;
  const openElections = has.elections
    ? Number(
        (
          await db.query(
            `SELECT count(*) AS n FROM public.elections
             WHERE status::text = 'VOTING_OPEN'
                OR (status::text = ANY ($1::text[]) AND admin_closed_at IS NULL AND sealed_at IS NULL
                    AND voting_start_at <= now() AND voting_end_at > now())`,
            [AUTO_OPEN_STATUSES],
          )
        )[0].n,
      )
    : 0;
  return { votes, openElections };
}

/** @param {{ votes: number, openElections: number }} s @returns {string[]} */
export function votingRefusals(s) {
  const out = [];
  if (s.votes > 0) out.push(`${s.votes} vote row(s) exist`);
  if (s.openElections > 0) out.push(`${s.openElections} election(s) have voting open`);
  return out;
}
