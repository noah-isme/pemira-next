import "server-only";
import type { Principal } from "../auth/require-auth";
import { now } from "../clock";
import { query } from "../db";
import { getCurrentElection } from "../election/public";
import { tpsNotFound } from "./admin";
import { checkinNotFound, effectiveStatus, ITEM_JOINS, itemColumns, toCheckinItem, type CheckinItem, type CheckinItemRow, type CheckinState } from "./checkin";

/**
 * What the operator panel reads (docs/tps-flow.md 5.2): voter-side tables only, never `votes` or `candidates`, and
 * every check-in in its effective state. Nothing here writes or locks.
 */
export type Summary = Record<"pending" | "approved" | "used" | "rejected" | "expired" | "cancelled", number>;
const STATES = ["PENDING", "APPROVED", "USED", "REJECTED", "EXPIRED", "CANCELLED"] as const satisfies readonly CheckinState[];

/** One row of counters over `rows`, a relation with the effective `status`. */
const COUNTERS = STATES.map((s) => `count(*) FILTER (WHERE status = '${s}') AS n_${s.toLowerCase()}`).join(", ");
type CounterRow = Record<`n_${keyof Summary}`, number>;
const toSummary = (r: CounterRow): Summary => ({
  pending: r.n_pending,
  approved: r.n_approved,
  used: r.n_used,
  rejected: r.n_rejected,
  expired: r.n_expired,
  cancelled: r.n_cancelled,
});

type DashboardRow = CounterRow & {
  election_status: string;
  voting_start_at: Date | null;
  voting_end_at: Date | null;
  code: string;
  name: string;
  location: string;
  status: string;
  open_time: string;
  close_time: string;
  me_name: string;
  last_activity_at: Date | null;
};

export async function getDashboard(electionId: number, tpsId: number, me: Principal) {
  const at = now();
  const r = (
    await query<DashboardRow>(
      `SELECT e.status::text AS election_status, e.voting_start_at, e.voting_end_at, t.code, t.name, t.location, t.status::text AS status,
              t.open_time::text AS open_time, t.close_time::text AS close_time, (SELECT full_name FROM user_accounts WHERE id = $4) AS me_name, n.*
         FROM tps t JOIN elections e ON e.id = t.election_id
        CROSS JOIN LATERAL (
          SELECT ${COUNTERS}, max(greatest(created_at, approved_at, ended_at)) AS last_activity_at
            FROM (SELECT ${effectiveStatus("c", "e", "$3")} AS status, c.created_at, c.approved_at, c.ended_at FROM tps_checkins c WHERE c.tps_id = t.id) AS s
        ) n
        WHERE t.id = $2 AND t.election_id = $1`,
      [electionId, tpsId, at, me.accountId],
    )
  ).rows[0];
  if (!r) throw tpsNotFound();
  return {
    election: { id: electionId, status: r.election_status, voting_start_at: r.voting_start_at, voting_end_at: r.voting_end_at },
    tps: { id: tpsId, code: r.code, name: r.name, location: r.location, status: r.status, open_time: r.open_time, close_time: r.close_time },
    me: { user_id: me.accountId, name: r.me_name, role: me.role },
    summary: toSummary(r),
    last_activity_at: r.last_activity_at,
    server_now: at,
  };
}

export type CheckinFilter = "OPEN" | "ALL" | CheckinState;
export const isCheckinFilter = (v: string): v is CheckinFilter => v === "OPEN" || v === "ALL" || (STATES as readonly string[]).includes(v);

type ListRow = CounterRow & ({ id: null } | CheckinItemRow);

/**
 * The queue (`OPEN`, oldest first) and the history (anything else, latest change first), with the station's counters.
 * One statement: this is the panel's poll (8.3). `before` is the last id of the previous page, in either order.
 */
export async function listCheckins(electionId: number, tpsId: number, q: { filter: CheckinFilter; limit: number; before: number | null }) {
  const at = now();
  const queue = q.filter === "OPEN";
  // A row that ran out changed when it did, although nobody has stored that.
  const page = queue
    ? { where: "s.status IN ('PENDING', 'APPROVED')", cursor: "(s.created_at, s.id) > (b.created_at, b.id)", order: "created_at, id" }
    : { where: "($3 = 'ALL' OR s.status = $3)", cursor: "(s.changed_at, s.id) < (b.changed_at, b.id)", order: "changed_at DESC, id DESC" };
  const { rows } = await query<ListRow>(
    `WITH s AS MATERIALIZED (
       SELECT x.id, x.created_at, x.status, coalesce(x.ended_at, CASE WHEN x.status = 'EXPIRED' THEN least(x.expires_at, $4::timestamptz) END, x.approved_at, x.created_at) AS changed_at
         FROM (SELECT c.id, c.created_at, c.approved_at, c.ended_at, c.expires_at, ${effectiveStatus("c", "e", "$4")} AS status
                 FROM tps_checkins c JOIN elections e ON e.id = c.election_id WHERE c.election_id = $1 AND c.tps_id = $2) x
     ), page AS (
       SELECT s.id, s.created_at, s.changed_at FROM s
        WHERE ${page.where} AND $3::text IS NOT NULL AND ($5::bigint IS NULL OR EXISTS (SELECT 1 FROM s b WHERE b.id = $5 AND ${page.cursor}))
        ORDER BY ${page.order} LIMIT $6
     )
     SELECT n.*, i.*
       FROM tps t CROSS JOIN (SELECT ${COUNTERS} FROM s) n
       LEFT JOIN (SELECT page.changed_at, ${itemColumns("$4")} FROM page JOIN (${ITEM_JOINS}) ON c.id = page.id) i ON true
      WHERE t.id = $2 AND t.election_id = $1
      ORDER BY ${page.order.replace(/\b(created_at|changed_at|id)\b/g, "i.$1")}`,
    [electionId, tpsId, q.filter, at, q.before, q.limit + 1],
  );
  if (rows.length === 0) throw tpsNotFound();
  const found = rows.filter((r): r is CounterRow & CheckinItemRow => r.id !== null);
  const items: CheckinItem[] = found.slice(0, q.limit).map(toCheckinItem);
  return { items, summary: toSummary(rows[0]), server_now: at, next_before: found.length > q.limit ? items[items.length - 1].id : null };
}

export async function getCheckin(electionId: number, tpsId: number, id: number): Promise<CheckinItem> {
  const r = await query<CheckinItemRow>(`SELECT ${itemColumns("$4")} FROM ${ITEM_JOINS} WHERE c.id = $3 AND c.election_id = $1 AND c.tps_id = $2`, [electionId, tpsId, id, now()]);
  if (!r.rows[0]) throw checkinNotFound();
  return toCheckinItem(r.rows[0]);
}

/** Approvals and votes per hour of the station (UTC+7), from the check-ins' own times. */
export async function getTimeline(electionId: number, tpsId: number): Promise<{ hour: string; checked_in: number; voted: number }[]> {
  if ((await query("SELECT 1 FROM tps WHERE id = $2 AND election_id = $1", [electionId, tpsId])).rows.length === 0) throw tpsNotFound();
  const { rows } = await query<{ hour: string; checked_in: number; voted: number }>(
    `SELECT to_char(date_trunc('hour', at AT TIME ZONE 'Asia/Jakarta'), 'YYYY-MM-DD"T"HH24:00:00"+07:00"') AS hour,
            count(*) FILTER (WHERE kind = 'approved') AS checked_in, count(*) FILTER (WHERE kind = 'used') AS voted
       FROM tps_checkins c CROSS JOIN LATERAL (VALUES ('approved', c.approved_at), ('used', c.used_at)) AS x(kind, at)
      WHERE c.election_id = $1 AND c.tps_id = $2 AND at IS NOT NULL
      GROUP BY 1 ORDER BY 1`,
    [electionId, tpsId],
  );
  return rows;
}

/** The stations this account works at in the current election: an operator's own, an admin's every active one. */
export async function getAssignments(me: Principal) {
  const election = await getCurrentElection();
  const { rows } = await query<{ id: number; code: string; name: string; status: string }>(
    `SELECT id, code, name, status::text AS status FROM tps WHERE election_id = $1 AND ${me.role === "TPS_OPERATOR" ? "id = $2" : "status = 'ACTIVE' AND $2::bigint IS NULL"} ORDER BY code`,
    [election.id, me.role === "TPS_OPERATOR" ? me.tpsId : null],
  );
  return rows.map((tps) => ({ election_id: election.id, tps }));
}
