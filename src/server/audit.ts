import "server-only";
import { now } from "./clock";
import { query, type Tx } from "./db";

/**
 * `admin_audit_log` (plan C8): operationally important events, because Hobby keeps runtime logs one hour.
 * Rule of vote secrecy: a row about a voter never names a candidate. The table enforces it for
 * `entity_type = 'voter'` (chk_admin_audit_log_voter_rows_no_candidate); this helper refuses earlier and more
 * broadly: no row may carry a candidate key together with any voter-identifying key, at any depth.
 */
export type AuditEntry = {
  actorAccountId?: number | null;
  action: string;
  entityType?: string | null;
  entityId?: string | number | null;
  metadata?: Record<string, unknown>;
  requestId?: string | null;
};

const CANDIDATE_KEY = /^(candidate|candidate_id|candidateid|candidate_number|candidate_name|candidates|choice|ballot_choice)$/i;
const VOTER_KEY = /^(voter|voter_id|voterid|voter_ids|nim|username|account_id|user_id|voter_status_id|checkin_id)$/i;

export class AuditSecrecyError extends Error {
  constructor() {
    super("an audit row may not pair a voter with a candidate");
    this.name = "AuditSecrecyError";
  }
}

function keysDeep(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysDeep(x, out);
    }
  }
  return out;
}

export function assertAuditSecrecy(e: AuditEntry) {
  const keys = [...keysDeep(e.metadata ?? {})];
  const hasCandidate = keys.some((k) => CANDIDATE_KEY.test(k)) || e.entityType === "candidate";
  const aboutVoter = e.entityType === "voter" || keys.some((k) => VOTER_KEY.test(k));
  if (hasCandidate && aboutVoter) throw new AuditSecrecyError();
}

const INSERT = `INSERT INTO admin_audit_log (actor_account_id, action, entity_type, entity_id, metadata, request_id, created_at)
                VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING id`;

/**
 * Write one audit row. Pass the transaction (`tx`) when the row must commit or roll back with the change it
 * records; pass `null` for an event outside any transaction (a 5xx, a refused request).
 */
export async function writeAudit(tx: Tx | null, e: AuditEntry): Promise<number> {
  if (!/^[a-z][a-z0-9_.-]{1,99}$/.test(e.action)) throw new Error(`audit action ${JSON.stringify(e.action)} is not a dotted lower-case name`);
  assertAuditSecrecy(e);
  const params = [
    e.actorAccountId ?? null,
    e.action,
    e.entityType ?? null,
    e.entityId === undefined || e.entityId === null ? null : String(e.entityId),
    JSON.stringify(e.metadata ?? {}),
    e.requestId ?? null,
    now(),
  ];
  const r = tx ? await tx.query<{ id: number }>(INSERT, params) : await query<{ id: number }>(INSERT, params);
  return r.rows[0].id;
}
