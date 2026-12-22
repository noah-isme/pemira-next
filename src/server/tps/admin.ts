import "server-only";
import { hashPassword } from "../auth/password";
import { writeAudit } from "../audit";
import { votingHasOpened } from "../candidate/admin";
import { now } from "../clock";
import { query, sqlState, withTx, type Tx } from "../db";
import { conflict, notFound } from "../http/errors";
import { lockAccounts, lockCheckins, lockElectionForUpdate } from "../locks";

/**
 * Admin management of polling stations and their operators (port of pemira-api/internal/tps/admin_*.go and the
 * operator handlers of http_handler.go). Station QR: ./station-qr.ts.
 *
 * Secrecy: nothing here reads `votes` next to a voter-side table. The one query on `votes` asks only whether
 * any ballot names the station (deletion refusal).
 */
export const tpsNotFound = () => notFound("TPS_NOT_FOUND", "TPS tidak ditemukan.");
const codeTaken = () => conflict("TPS_CODE_DUPLICATE", "Kode TPS sudah digunakan");

export type Actor = { accountId: number; requestId: string };

const audit = (actor: Actor, action: string, tpsId: number, metadata: Record<string, unknown> = {}) => ({
  actorAccountId: actor.accountId,
  requestId: actor.requestId,
  action,
  entityType: "tps",
  entityId: tpsId,
  metadata,
});

// ------------------------------------------------------------------------------------------------ stations

type TpsRow = {
  id: number;
  code: string;
  name: string;
  location: string;
  capacity_estimate: number | null;
  status: string;
  open_time: string;
  close_time: string;
  pic_name: string | null;
  pic_phone: string | null;
  notes: string | null;
  has_active_qr: boolean;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = `t.id, t.code, t.name, t.location, t.capacity_estimate, t.status::text AS status,
  t.open_time::text AS open_time, t.close_time::text AS close_time, t.pic_name, t.pic_phone, t.notes,
  EXISTS(SELECT 1 FROM tps_qr q WHERE q.tps_id = t.id AND q.is_active) AS has_active_qr, t.created_at, t.updated_at`;

function toDto(r: TpsRow) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    location: r.location,
    capacity: r.capacity_estimate ?? 0,
    is_active: r.status === "ACTIVE",
    open_time: r.open_time,
    close_time: r.close_time,
    ...(r.pic_name !== null && { pic_name: r.pic_name }),
    ...(r.pic_phone !== null && { pic_phone: r.pic_phone }),
    ...(r.notes !== null && { notes: r.notes }),
    has_active_qr: r.has_active_qr,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export async function listStations(electionId: number) {
  const { rows } = await query<TpsRow>(`SELECT ${COLUMNS} FROM tps t WHERE t.election_id = $1 ORDER BY t.code`, [electionId]);
  return rows.map(toDto);
}

export async function getStation(id: number) {
  const row = (await query<TpsRow>(`SELECT ${COLUMNS} FROM tps t WHERE t.id = $1`, [id])).rows[0];
  if (!row) throw tpsNotFound();
  return toDto(row);
}

export type StationInput = {
  code?: string;
  name?: string;
  location?: string;
  capacity?: number;
  is_active?: boolean;
  open_time?: string;
  close_time?: string;
  pic_name?: string;
  pic_phone?: string;
  notes?: string;
};

/** Request field to column, in a fixed order (the only column names that reach SQL). */
const WRITABLE = [
  ["code", "code"],
  ["name", "name"],
  ["location", "location"],
  ["capacity", "capacity_estimate"],
  ["open_time", "open_time"],
  ["close_time", "close_time"],
  ["pic_name", "pic_name"],
  ["pic_phone", "pic_phone"],
  ["notes", "notes"],
] as const;

function assignments(input: StationInput): { columns: string[]; values: unknown[] } {
  const given = WRITABLE.filter(([field]) => input[field] !== undefined);
  const columns: string[] = given.map(([, column]) => column);
  const values: unknown[] = given.map(([field]) => input[field]);
  if (input.is_active !== undefined) {
    columns.push("status");
    values.push(input.is_active ? "ACTIVE" : "DRAFT");
  }
  return { columns, values };
}

function mapStationWrite(e: unknown): never {
  if (sqlState(e) === "23505") throw codeTaken();
  if (sqlState(e) === "23503") throw notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");
  throw e;
}

/** `voting_date` has no API field (Go: CURRENT_DATE); it is today in UTC+7. */
const jakartaToday = () => new Date(now().getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

export async function createStation(electionId: number, input: StationInput, actor: Actor) {
  const { columns, values } = assignments({ capacity: 0, open_time: "08:00", close_time: "17:00", is_active: true, ...input });
  const all = ["election_id", "voting_date", ...columns];
  const params = [electionId, jakartaToday(), ...values];
  try {
    return await withTx(async (tx) => {
      const id = (
        await tx.query<{ id: number }>(`INSERT INTO tps (${all.join(", ")}) VALUES (${all.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, params)
      ).rows[0].id;
      await writeAudit(tx, audit(actor, "tps.create", id, { election_id: electionId }));
      return toDto((await tx.query<TpsRow>(`SELECT ${COLUMNS} FROM tps t WHERE t.id = $1`, [id])).rows[0]);
    });
  } catch (e) {
    return mapStationWrite(e);
  }
}

export async function updateStation(id: number, input: StationInput, actor: Actor) {
  const { columns, values } = assignments(input);
  if (columns.length === 0) return getStation(id);
  try {
    return await withTx(async (tx) => {
      const updated = await tx.query(`UPDATE tps SET ${columns.map((c, i) => `${c} = $${i + 2}`).join(", ")} WHERE id = $1 RETURNING id`, [id, ...values]);
      if (updated.rows.length === 0) throw tpsNotFound();
      await writeAudit(tx, audit(actor, "tps.update", id, { fields: columns }));
      return toDto((await tx.query<TpsRow>(`SELECT ${COLUMNS} FROM tps t WHERE t.id = $1`, [id])).rows[0]);
    });
  } catch (e) {
    return mapStationWrite(e);
  }
}

const locked = (why: string) => conflict("TPS_LOCKED", `TPS tidak dapat dihapus: ${why}.`);

/**
 * Refused once any check-in or vote refers to the station, or the election's voting has opened. The election row
 * is locked FOR UPDATE, which conflicts with the casts' and check-ins' FOR KEY SHARE: none can appear between
 * the checks and the delete (tps_checkins cascades from tps).
 */
export async function deleteStation(id: number, actor: Actor): Promise<void> {
  const electionId = (await query<{ election_id: number }>("SELECT election_id FROM tps WHERE id = $1", [id])).rows[0]?.election_id;
  if (electionId === undefined) throw tpsNotFound();
  try {
    await withTx(async (tx) => {
      const election = await lockElectionForUpdate(tx, electionId);
      if (!election) throw tpsNotFound();
      const exists = async (sql: string, params: unknown[]) => (await tx.query(sql, params)).rows.length > 0;
      if (await exists("SELECT 1 FROM tps_checkins WHERE tps_id = $1 LIMIT 1", [id])) throw locked("sudah ada check-in di TPS ini");
      if (await exists("SELECT 1 FROM votes WHERE election_id = $1 AND tps_id = $2 LIMIT 1", [electionId, id])) throw locked("sudah ada suara dari TPS ini");
      if (await exists("SELECT 1 FROM voter_status WHERE election_id = $1 AND tps_id = $2 LIMIT 1", [electionId, id])) {
        throw locked("sudah ada suara dari TPS ini");
      }
      if (await votingHasOpened(tx, election)) throw locked("pemungutan suara sudah dibuka");
      const gone = await tx.query("DELETE FROM tps WHERE id = $1 RETURNING id", [id]);
      if (gone.rows.length === 0) throw tpsNotFound();
      await writeAudit(tx, audit(actor, "tps.delete", id, { election_id: electionId }));
    });
  } catch (e) {
    if (sqlState(e) === "23503") throw locked("masih dirujuk oleh data lain");
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ operators

/** The station, and, for the election-scoped paths, that it belongs to that election. */
export async function assertStation(tpsId: number, electionId?: number): Promise<void> {
  const row = (await query<{ election_id: number }>("SELECT election_id FROM tps WHERE id = $1", [tpsId])).rows[0];
  if (!row || (electionId !== undefined && row.election_id !== electionId)) throw tpsNotFound();
}

export type Operator = { user_id: number; username: string; name: string; email: string };

export async function listOperators(tpsId: number, opts: { activeOnly: boolean }): Promise<Operator[]> {
  const { rows } = await query<Operator>(
    `SELECT id AS user_id, username, full_name AS name, coalesce(email, '') AS email FROM user_accounts
      WHERE tps_id = $1 AND role = 'TPS_OPERATOR'${opts.activeOnly ? " AND is_active" : ""} ORDER BY username`,
    [tpsId],
  );
  return rows;
}

export async function createOperator(
  tpsId: number,
  input: { username: string; password: string; name: string; email: string },
  actor: Actor,
): Promise<Operator> {
  const hash = await hashPassword(input.password);
  const name = input.name.trim() || input.username;
  const email = input.email.trim();
  try {
    return await withTx(async (tx) => {
      const id = (
        await tx.query<{ id: number }>(
          `INSERT INTO user_accounts (username, email, password_hash, full_name, role, tps_id, is_active, activated_at)
           VALUES ($1, $2, $3, $4, 'TPS_OPERATOR', $5, true, $6) RETURNING id`,
          [input.username, email || null, hash, name, tpsId, now()],
        )
      ).rows[0].id;
      await writeAudit(tx, audit(actor, "tps.operator.create", tpsId, { account_id: id }));
      return { user_id: id, username: input.username, name, email };
    });
  } catch (e) {
    if (sqlState(e) === "23505") throw conflict("OPERATOR_EXISTS", "Operator sudah ada");
    throw e;
  }
}

/**
 * Locks for deleting an account, before the DELETE: its foreign keys clear the account from the check-ins it approved
 * or rejected, so those come first, as for everyone else. A check-in it approves between the two statements is not
 * among them; the caller's retry is for that.
 */
export async function lockAccountForDelete(tx: Tx, accountId: number): Promise<void> {
  const acted = await tx.query<{ id: number }>("SELECT id FROM tps_checkins WHERE approved_by_id = $1 OR rejected_by_id = $1 ORDER BY id", [accountId]);
  await lockCheckins(tx, acted.rows.map((r) => r.id));
  await lockAccounts(tx, [accountId]);
}

/** The operator account is deleted (its sessions cascade). */
export async function deleteOperator(tpsId: number, userId: number, actor: Actor): Promise<void> {
  await withTx(async (tx) => {
    await lockAccountForDelete(tx, userId);
    const gone = await tx.query("DELETE FROM user_accounts WHERE id = $1 AND tps_id = $2 AND role = 'TPS_OPERATOR' RETURNING id", [userId, tpsId]);
    if (gone.rows.length === 0) throw notFound("OPERATOR_NOT_FOUND", "Operator tidak ditemukan");
    await writeAudit(tx, audit(actor, "tps.operator.delete", tpsId, { account_id: userId }));
  }, { retry: true });
}

// ------------------------------------------------------------------------------------------------ allocation and activity
// There is no pre-allocation of voters to stations (docs/tps-flow.md 5.3): "this station's voters" are those
// who checked in here or voted here. Every time comes from a voter-side table.

async function stationElection(tpsId: number, electionId?: number): Promise<number> {
  const row = (await query<{ election_id: number }>("SELECT election_id FROM tps WHERE id = $1", [tpsId])).rows[0];
  if (!row || (electionId !== undefined && row.election_id !== electionId)) throw tpsNotFound();
  return row.election_id;
}

/** $1 election, $2 station: one row per voter of the station. */
const STATION_VOTERS = `WITH here AS (
    SELECT voter_id FROM tps_checkins WHERE election_id = $1 AND tps_id = $2
    UNION
    SELECT voter_id FROM voter_status WHERE election_id = $1 AND tps_id = $2
  ), station AS (
    SELECT h.voter_id, coalesce(vs.has_voted AND vs.tps_id = $2, false) AS voted, vs.tps_id, vs.voted_at
      FROM here h LEFT JOIN voter_status vs ON vs.election_id = $1 AND vs.voter_id = h.voter_id
  )`;

async function stationTotals(electionId: number, tpsId: number) {
  return (
    await query<{ total: number; voted: number }>(
      `${STATION_VOTERS} SELECT count(*) AS total, count(*) FILTER (WHERE voted) AS voted FROM station`,
      [electionId, tpsId],
    )
  ).rows[0];
}

export async function getAllocation(tpsId: number, electionId?: number) {
  const election = await stationElection(tpsId, electionId);
  const { total, voted } = await stationTotals(election, tpsId);
  const voters = (
    await query<{ voter_id: number; nim: string; name: string; has_voted: boolean; voted_at: Date | null }>(
      `${STATION_VOTERS}
       SELECT v.id AS voter_id, v.nim, v.name, s.voted AS has_voted, CASE WHEN s.voted THEN s.voted_at END AS voted_at
         FROM station s JOIN voters v ON v.id = s.voter_id ORDER BY v.nim LIMIT 100`,
      [election, tpsId],
    )
  ).rows.map(({ voted_at, ...v }) => ({ ...v, ...(voted_at !== null && { voted_at }) }));
  return { total_tps_voters: total, allocated_to_this_tps: total, voted, not_voted: total - voted, ...(voters.length > 0 && { voters }) };
}

export async function getActivity(tpsId: number, electionId?: number) {
  const election = await stationElection(tpsId, electionId);
  const { total, voted } = await stationTotals(election, tpsId);
  const at = now();
  const today = (
    await query<{ n: number }>(
      `SELECT count(*) AS n FROM tps_checkins
        WHERE tps_id = $1 AND (scan_at AT TIME ZONE 'Asia/Jakarta')::date = ($2::timestamptz AT TIME ZONE 'Asia/Jakarta')::date`,
      [tpsId, at],
    )
  ).rows[0].n;
  const timeline = (
    await query<{ hour: string; checkins: number; approved: number; voted: number }>(
      `SELECT to_char(date_trunc('hour', scan_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:00:00"Z"') AS hour,
              count(*) AS checkins,
              count(*) FILTER (WHERE status IN ('APPROVED', 'USED')) AS approved,
              count(*) FILTER (WHERE status = 'USED') AS voted
         FROM tps_checkins
        WHERE tps_id = $1 AND scan_at >= $2::timestamptz - interval '24 hours'
        GROUP BY 1 ORDER BY 1`,
      [tpsId, at],
    )
  ).rows;
  return { checkins_today: today, voted, not_voted: total - voted, timeline: timeline.length > 0 ? timeline : null };
}
