import "server-only";
import { now } from "../clock";
import { query, sqlState, withTx } from "../db";
import { buildPhases, deriveCurrentPhase, lazyTransition, type ElectionPhase, type ElectionStatus, type PhaseWindows } from "./phase";

/**
 * Public election reads (port of pemira-api/internal/election/service.go and repository_pgx.go):
 * `GET /elections/current`, `GET /elections`, `GET /elections/{id}/phases` (and `/timeline`).
 *
 * The lazy status update (lock table, row "Lazy status update on a read") runs in its own short transaction,
 * a plain conditional `UPDATE` of the election row that takes no lock helper and is never inside another
 * transaction (`withTx` refuses nesting). Its row lock conflicts with the close and seal's `FOR UPDATE` but not
 * with a cast's `FOR KEY SHARE`, so a poll never queues behind casts; a `lock_timeout` bounds the wait behind a
 * close, after which the read answers with the status it read. As in Go, a failed update never fails the read.
 */
export type ElectionRow = PhaseWindows & {
  id: number;
  year: number;
  name: string;
  code: string;
  status: ElectionStatus;
  online_enabled: boolean;
  tps_enabled: boolean;
  admin_closed_at: Date | null;
  sealed_at: Date | null;
};

const COLUMNS = `id, year, name, code, status::text AS status, online_enabled, tps_enabled,
  registration_start_at, registration_end_at, verification_start_at, verification_end_at,
  campaign_start_at, campaign_end_at, quiet_start_at, quiet_end_at, voting_start_at, voting_end_at,
  recap_start_at, recap_end_at, admin_closed_at, sealed_at`;

/** Go's `CurrentElectionDTO`: `current_phase`, the voting bounds and `phases` are omitted when empty. */
export type PublicElection = {
  id: number;
  year: number;
  name: string;
  slug: string;
  status: ElectionStatus;
  current_phase?: string;
  voting_start_at?: Date;
  voting_end_at?: Date;
  online_enabled: boolean;
  tps_enabled: boolean;
  phases?: ElectionPhase[];
};

export class ElectionNotFoundError extends Error {
  constructor() {
    super("election not found");
    this.name = "ElectionNotFoundError";
  }
}

export async function getElectionRow(id: number): Promise<ElectionRow | null> {
  return (await query<ElectionRow>(`SELECT ${COLUMNS} FROM elections WHERE id = $1`, [id])).rows[0] ?? null;
}

/** How long a read waits for the election row behind a close or seal before it gives up its update. */
export const LAZY_UPDATE_LOCK_TIMEOUT_MS = 1000;

export type LazyUpdateLog = (line: string) => void;

/**
 * Apply the lazy transition due at `now()`, if any, and return the status the read reports. The UPDATE is a
 * compare-and-set on the status it read (and on `admin_closed_at`/`sealed_at` being null for an opening), and the stored
 * schedule must still make it due: two concurrent reads change the row once, and neither a status nor a schedule
 * written meanwhile by an admin is overruled by what this read saw before.
 */
export async function applyLazyStatus(e: ElectionRow, log: LazyUpdateLog = (l) => console.warn(l)): Promise<ElectionStatus> {
  const at = now();
  const t = lazyTransition(e, at);
  if (!t) return e.status;
  try {
    const updated = await withTx(async (tx) => {
      await tx.query(`SET LOCAL lock_timeout = '${LAZY_UPDATE_LOCK_TIMEOUT_MS}ms'`);
      const r = await tx.query<{ status: ElectionStatus }>(
        `UPDATE elections SET status = $1::election_status
          WHERE id = $2 AND status = $3::election_status AND sealed_at IS NULL
            AND CASE WHEN $1::election_status = 'VOTING_OPEN'
                     THEN admin_closed_at IS NULL AND voting_start_at <= $4 AND voting_end_at > $4
                     ELSE voting_end_at <= $4 END
          RETURNING status::text AS status`,
        [t.to, e.id, t.from, at],
      );
      return r.rows[0]?.status ?? null;
    });
    if (updated) e.status = updated;
  } catch (err) {
    log(`[election] lazy status update of election ${e.id} (${t.from} -> ${t.to}) not applied: ${sqlState(err) ?? ""} ${err instanceof Error ? err.message : String(err)}`);
  }
  return e.status;
}

export function toPublicElection(e: ElectionRow, at: Date): PublicElection {
  const phases = buildPhases(e);
  // An admin close keeps the schedule (voting_end_at), so that window is no longer the current phase.
  const current = deriveCurrentPhase(e.admin_closed_at ? phases.filter((p) => p.key !== "VOTING") : phases, at);
  // Key order as Go writes it. Go prefers the VOTING phase's window, which is the same two columns.
  return {
    id: e.id,
    year: e.year,
    name: e.name,
    slug: e.code,
    status: e.status,
    ...(current ? { current_phase: current } : {}),
    ...(e.voting_start_at ? { voting_start_at: e.voting_start_at } : {}),
    ...(e.voting_end_at ? { voting_end_at: e.voting_end_at } : {}),
    online_enabled: e.online_enabled,
    tps_enabled: e.tps_enabled,
    ...(phases.length > 0 ? { phases } : {}),
  };
}

/** Up to 10 elections that are not archived, newest year first (Go's ListPublicElections). */
async function listPublicRows(): Promise<ElectionRow[]> {
  return (await query<ElectionRow>(`SELECT ${COLUMNS} FROM elections WHERE status <> 'ARCHIVED' ORDER BY year DESC, id DESC LIMIT 10`)).rows;
}

/**
 * `GET /elections/current` (Go's GetCurrentElection):
 * 1. the election named by `app_settings.active_election_id`, if it exists (any status);
 * 2. else the first of REGISTRATION, CAMPAIGN, VOTING_OPEN (that priority, newest id first);
 * 3. else the first public election. Each gets its lazy update, so that all callers agree on whether voting is open.
 */
export async function getCurrentElection(): Promise<PublicElection> {
  let e: ElectionRow | null = null;
  const setting = (await query<{ value: string }>("SELECT value FROM app_settings WHERE key = 'active_election_id'")).rows[0];
  const activeId = setting ? leadingInt(setting.value) : null;
  if (activeId !== null && activeId > 0) e = await getElectionRow(activeId);
  if (!e) {
    e =
      (
        await query<ElectionRow>(
          `SELECT ${COLUMNS} FROM elections WHERE status IN ('REGISTRATION', 'CAMPAIGN', 'VOTING_OPEN')
            ORDER BY CASE status WHEN 'REGISTRATION' THEN 1 WHEN 'CAMPAIGN' THEN 2 WHEN 'VOTING_OPEN' THEN 3 END, id DESC
            LIMIT 1`,
        )
      ).rows[0] ?? null;
  }
  e ??= (await listPublicRows())[0] ?? null;
  if (!e) throw new ElectionNotFoundError();
  await applyLazyStatus(e);
  return toPublicElection(e, now());
}

/** `GET /elections`: each listed election gets its lazy update, one short transaction each. */
export async function listPublicElections(): Promise<PublicElection[]> {
  const rows = await listPublicRows();
  for (const e of rows) await applyLazyStatus(e);
  const at = now();
  return rows.map((e) => toPublicElection(e, at));
}

/** `GET /elections/{id}/phases`: `phases` is always an array (Go: not omitempty). No status update. */
export async function getPublicPhases(id: number): Promise<{ election_id: number; phases: ElectionPhase[] }> {
  const e = await getElectionRow(id);
  if (!e) throw new ElectionNotFoundError();
  return { election_id: e.id, phases: buildPhases(e) };
}

/** Go's `fmt.Sscanf("%d")`: an optional sign and leading digits; anything else is no value. */
function leadingInt(v: string): number | null {
  const m = /^\s*([+-]?\d+)/.exec(v);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) ? n : null;
}
