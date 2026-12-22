import "server-only";
import { writeAudit } from "../audit";
import { now } from "../clock";
import { query, sqlState, withTx, type Tx } from "../db";
import { ApiError, badRequest, conflict, notFound, unprocessable } from "../http/errors";
import { expireOpenCheckins, lockElectionForSchedule, type LockedElection } from "../locks";
import { autoSealIsDue, nobodyVoted, sealInTx, vacuumVotes, votingWasOpened, type SealOutcome } from "../results/seal";
import { lockElectionOrBusy } from "./busy";
import type { ElectionStatus, PhaseKey, PhaseWindows } from "./phase";

/**
 * Admin election management (port of pemira-api/internal/election/admin_service.go and admin_repository_pgx.go).
 *
 * Differences from Go (register DEV-E1..E3, DEV-M4..M8):
 * - open, close and archive run under the election row lock (src/server/locks.ts) and write an audit row in the
 *   same transaction;
 * - close records `admin_closed_at` and keeps a scheduled `voting_end_at` (schema: "voting_end_at stays the
 *   schedule"); an election without one gets the closing instant, as Go;
 * - close expires every open check-in and then seals (plan step 23); archive needs a sealed election;
 * - a sealed election refuses open, close and any change of its voting window or status with 409;
 * - `tps_require_ballot_qr` does not exist (no printed ballot QR).
 */
export type AdminElectionRow = PhaseWindows & {
  id: number;
  year: number;
  name: string;
  code: string;
  slug: string;
  description: string | null;
  academic_year: string | null;
  status: ElectionStatus;
  announcement_at: Date | null;
  finished_at: Date | null;
  online_enabled: boolean;
  tps_enabled: boolean;
  online_login_url: string | null;
  online_max_sessions_per_voter: number | null;
  tps_require_checkin: boolean | null;
  tps_max: number | null;
  admin_closed_at: Date | null;
  sealed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

const COLUMNS = `id, year, name, code, COALESCE(slug, '') AS slug, description, academic_year, status::text AS status,
  registration_start_at, registration_end_at, verification_start_at, verification_end_at,
  campaign_start_at, campaign_end_at, quiet_start_at, quiet_end_at, voting_start_at, voting_end_at,
  recap_start_at, recap_end_at, announcement_at, finished_at, online_enabled, tps_enabled, online_login_url,
  online_max_sessions_per_voter, tps_require_checkin, tps_max, admin_closed_at, sealed_at, created_at, updated_at`;

export const electionMissing = () => notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");
export const electionSealed = () => conflict("ELECTION_SEALED", "Pemilu sudah disegel; jadwal voting dan statusnya tidak dapat diubah.");

/** Database refusals of an admin write to the envelope; never a 500 for a sealed election or a bad value. */
export async function mapWriteErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError) throw e;
    const state = sqlState(e);
    if (state === "P0001" && (e as { hint?: string }).hint === "pemira:election_sealed") throw electionSealed();
    if (state === "23505") throw conflict("CONFLICT", "Kode atau slug pemilu sudah dipakai.");
    if (state === "23514" && (e as { constraint?: string }).constraint === "chk_election_mode_enabled") {
      throw unprocessable("VALIDATION_ERROR", "online_enabled dan tps_enabled tidak boleh keduanya false.");
    }
    if (state === "22003" || state === "22008" || state === "22021") throw unprocessable("VALIDATION_ERROR", "Nilai tidak valid.");
    throw e;
  }
}

export async function getAdminRow(id: number): Promise<AdminElectionRow> {
  const e = (await query<AdminElectionRow>(`SELECT ${COLUMNS} FROM elections WHERE id = $1`, [id])).rows[0];
  if (!e) throw electionMissing();
  return e;
}

// ------------------------------------------------------------------------------------------ DTOs

const PHASES: readonly { key: PhaseKey; label: string; start: keyof PhaseWindows; end: keyof PhaseWindows }[] = [
  { key: "REGISTRATION", label: "Pendaftaran", start: "registration_start_at", end: "registration_end_at" },
  { key: "VERIFICATION", label: "Verifikasi Berkas", start: "verification_start_at", end: "verification_end_at" },
  { key: "CAMPAIGN", label: "Masa Kampanye", start: "campaign_start_at", end: "campaign_end_at" },
  { key: "QUIET_PERIOD", label: "Masa Tenang", start: "quiet_start_at", end: "quiet_end_at" },
  { key: "VOTING", label: "Voting", start: "voting_start_at", end: "voting_end_at" },
  { key: "RECAP", label: "Rekapitulasi", start: "recap_start_at", end: "recap_end_at" },
];

/** All six phases, unset bounds omitted (unlike the public list, which leaves incomplete phases out). */
export function adminPhases(e: PhaseWindows) {
  return PHASES.map((p) => ({
    key: p.key,
    label: p.label,
    ...(e[p.start] ? { start_at: e[p.start] as Date } : {}),
    ...(e[p.end] ? { end_at: e[p.end] as Date } : {}),
  }));
}

const PHASE_OF_STATUS: Partial<Record<ElectionStatus, PhaseKey>> = {
  REGISTRATION: "REGISTRATION",
  VERIFICATION: "VERIFICATION",
  CAMPAIGN: "CAMPAIGN",
  QUIET_PERIOD: "QUIET_PERIOD",
  VOTING_OPEN: "VOTING",
  VOTING_CLOSED: "RECAP",
  RECAP: "RECAP",
  CLOSED: "RECAP",
  ARCHIVED: "RECAP",
};

/** Go's computeCurrentPhase (both bounds inclusive). The voting window of an admin-closed election is not current. */
export function adminCurrentPhase(e: PhaseWindows & { status: ElectionStatus; admin_closed_at: Date | null }, at: Date): string {
  const t = at.getTime();
  for (const p of PHASES) {
    const s = e[p.start];
    const end = e[p.end];
    if (p.key === "VOTING" && e.admin_closed_at) continue;
    if (s && end && t >= s.getTime() && t <= end.getTime()) return p.key;
  }
  return PHASE_OF_STATUS[e.status] ?? e.status;
}

const opt = <K extends string, V>(key: K, v: V | null) => (v === null ? {} : ({ [key]: v } as Record<K, V>));

/** Go's AdminElectionDTO (list, create, PUT). */
export function toAdminElection(e: AdminElectionRow) {
  const windows: Record<string, Date> = {};
  for (const p of PHASES) {
    if (e[p.start]) windows[p.start] = e[p.start] as Date;
    if (e[p.end]) windows[p.end] = e[p.end] as Date;
  }
  return {
    id: e.id,
    year: e.year,
    name: e.name,
    code: e.code,
    ...(e.slug ? { slug: e.slug } : {}),
    ...opt("description", e.description),
    academic_year: e.academic_year ?? `${e.year - 1}/${e.year}`,
    status: e.status,
    current_phase: adminCurrentPhase(e, now()),
    ...windows,
    ...opt("announcement_at", e.announcement_at),
    ...opt("finished_at", e.finished_at),
    online_enabled: e.online_enabled,
    tps_enabled: e.tps_enabled,
    ...opt("online_login_url", e.online_login_url),
    ...opt("online_max_sessions_per_voter", e.online_max_sessions_per_voter),
    ...opt("tps_require_checkin", e.tps_require_checkin),
    ...opt("tps_max", e.tps_max),
    created_at: e.created_at,
    updated_at: e.updated_at,
  };
}

/**
 * Go's generalInfoResponse (GET one, and `election` of GET settings). Go puts the current phase into `status`
 * ("VOTING" for an open election, which the settings page does not know); here `status` is the stored status.
 */
export function toGeneralInfo(e: AdminElectionRow) {
  return {
    id: e.id,
    year: e.year,
    code: e.code,
    slug: e.slug,
    name: e.name,
    ...opt("description", e.description),
    academic_year: e.academic_year ?? `${e.year - 1}/${e.year}`,
    status: e.status,
    current_phase: adminCurrentPhase(e, now()),
    online_enabled: e.online_enabled,
    tps_enabled: e.tps_enabled,
    voting_window: {
      ...(e.voting_start_at ? { start_at: e.voting_start_at } : {}),
      ...(e.voting_end_at ? { end_at: e.voting_end_at } : {}),
    },
    phases: adminPhases(e),
    created_at: e.created_at,
    updated_at: e.updated_at,
  };
}

export function toPhases(e: AdminElectionRow) {
  return { election_id: e.id, phases: adminPhases(e) };
}

export function toModeSettings(e: AdminElectionRow) {
  return {
    election_id: e.id,
    online_enabled: e.online_enabled,
    tps_enabled: e.tps_enabled,
    online_settings: { ...opt("login_url", e.online_login_url), ...opt("max_sessions_per_voter", e.online_max_sessions_per_voter) },
    tps_settings: { ...opt("require_checkin", e.tps_require_checkin), ...opt("max_tps", e.tps_max) },
    updated_at: e.updated_at,
  };
}

// ------------------------------------------------------------------------------------------ reads

export type ListFilter = { year: number | null; status: string | null; search: string; page: number; limit: number };

export async function listElections(f: ListFilter) {
  const where: string[] = [];
  const args: unknown[] = [];
  const add = (v: unknown, sql: (n: string) => string) => {
    args.push(v);
    where.push(sql(`$${args.length}`));
  };
  if (f.year !== null) add(f.year, (n) => `year = ${n}::bigint`);
  if (f.status !== null) add(f.status, (n) => `status::text = ${n}`);
  if (f.search) add(`%${f.search}%`, (n) => `(name ILIKE ${n} OR code ILIKE ${n})`);
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query<{ n: number }>(`SELECT count(*) AS n FROM elections ${clause}`, args)).rows[0].n;
  const rows = (
    await query<AdminElectionRow>(
      `SELECT ${COLUMNS} FROM elections ${clause} ORDER BY year DESC, id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`,
      [...args, f.limit, (f.page - 1) * f.limit],
    )
  ).rows;
  return {
    items: rows.map(toAdminElection),
    pagination: { page: f.page, limit: f.limit, total_items: total, total_pages: Math.ceil(total / f.limit) },
  };
}

/** Turnout and head counts only: nothing per candidate. */
export async function getSummary(id: number) {
  const e = await getAdminRow(id);
  const r = (
    await query<Record<string, number>>(
      `SELECT
        (SELECT count(*) FROM candidates WHERE election_id = $1) AS total_candidates,
        (SELECT count(*) FROM candidates WHERE election_id = $1 AND status = 'APPROVED') AS published_candidates,
        (SELECT count(*) FROM voter_status WHERE election_id = $1) AS total_voters,
        (SELECT count(*) FROM election_voters WHERE election_id = $1 AND voting_method = 'ONLINE') AS online_voters,
        (SELECT count(*) FROM election_voters WHERE election_id = $1 AND voting_method = 'TPS') AS tps_voters,
        (SELECT count(*) FROM tps WHERE election_id = $1) AS total_tps,
        (SELECT count(*) FROM tps WHERE election_id = $1 AND status = 'ACTIVE') AS active_tps,
        (SELECT count(*) FROM votes WHERE election_id = $1) AS total_votes,
        (SELECT count(*) FROM votes WHERE election_id = $1 AND channel = 'ONLINE') AS online_votes,
        (SELECT count(*) FROM votes WHERE election_id = $1 AND channel = 'TPS') AS tps_votes`,
      [id],
    )
  ).rows[0];
  return {
    election_id: e.id,
    status: e.status,
    current_phase: adminCurrentPhase(e, now()),
    candidates: { total: r.total_candidates, published: r.published_candidates },
    dpt: { total_voters: r.total_voters, online_voters: r.online_voters, tps_voters: r.tps_voters },
    tps: { total_tps: r.total_tps, active_tps: r.active_tps },
    votes: { total_cast: r.total_votes, online_cast: r.online_votes, tps_cast: r.tps_votes },
  };
}

// ------------------------------------------------------------------------------------------ writes

export async function createElection(req: { year: number; name: string; slug: string; online_enabled: boolean; tps_enabled: boolean }) {
  return mapWriteErrors(async () => {
    const r = await query<AdminElectionRow>(
      `INSERT INTO elections (year, name, code, slug, status, online_enabled, tps_enabled)
       VALUES ($1, $2, $3, $3, 'DRAFT', $4, $5) RETURNING ${COLUMNS}`,
      [req.year, req.name, req.slug, req.online_enabled, req.tps_enabled],
    );
    return toAdminElection(r.rows[0]);
  });
}

/** `given` is `stored` as a form with minutes shows it. */
const isSameMinute = (given: Date, stored: Date) => given.getTime() === stored.getTime() - (stored.getTime() % 60_000);

/**
 * Whether a later start may take the opening back. Asked before any lock, because it decides which one is taken: the
 * schedule's lock lets votes go on, this case needs the one that keeps them out.
 */
const openedWithoutVotes = async (tx: Tx, id: number): Promise<boolean> =>
  (await tx.query("SELECT 1 FROM elections WHERE id = $1 AND status IN ('VOTING_OPEN', 'VOTING_CLOSED') AND sealed_at IS NULL", [id])).rows.length > 0 && (await nobodyVoted(tx, id));

/**
 * The columns `PUT /admin/elections/{id}` and `PUT .../phases` may set. A sealed election's voting window is refused by
 * the trigger (P0001 -> 409).
 *
 * The seal by the clock counts from `voting_end_at` and cannot be undone, so a change that would make it due at once
 * (a mistyped end) is refused: an admin who means it closes voting or seals. Every change of the end once voting was
 * opened, and any extension, writes an audit row. An end that is later and in the future extends voting, and:
 * - after an admin close clears `admin_closed_at` in the same UPDATE (DEV-E3); an admin opens voting again;
 * - after the scheduled end opens voting again by itself: only the old schedule had closed it.
 *
 * A start moved into the future while nobody has voted takes back an opening by the clock (DEV-E6): the election is a
 * DRAFT again, can be edited, and opens at the new start. With a vote recorded it only pauses voting until that start.
 */
export async function updateColumns(id: number, set: Record<string, unknown>, actor: Actor): Promise<AdminElectionRow> {
  const names = Object.keys(set);
  if (names.length === 0) return getAdminRow(id);
  return mapWriteErrors(() =>
    withTx(async (tx) => {
      const maybeWithdrawn = ((set.voting_start_at as Date | undefined)?.getTime() ?? 0) > now().getTime() && (await openedWithoutVotes(tx, id));
      const old = maybeWithdrawn ? await lockElectionOrBusy(tx, id) : await lockElectionForSchedule(tx, id);
      if (!old) throw electionMissing();
      const at = now();
      // The settings form knows minutes only and sends every phase: the stored end without its seconds is no change.
      const given = set.voting_end_at as Date | undefined;
      const end = given && old.voting_end_at && isSameMinute(given, old.voting_end_at) ? old.voting_end_at : given;
      const values = { ...set, ...(end ? { voting_end_at: end } : {}) };
      const assigns = names.map((n, i) => `${n} = $${i + 1}`);
      const later = end !== undefined && (old.voting_end_at === null || end > old.voting_end_at);
      const changed = end !== undefined && end.getTime() !== old.voting_end_at?.getTime();
      const extended = later && end > at;
      if (extended) assigns.push("admin_closed_at = NULL");
      const start = (set.voting_start_at as Date | undefined) ?? old.voting_start_at;
      const closedBySchedule = old.status === "VOTING_CLOSED" && !old.admin_closed_at && old.voting_end_at !== null && old.voting_end_at <= at;
      const newEnd = end ?? old.voting_end_at;
      const ahead = start !== null && start > at && newEnd !== null && newEnd > start;
      // Looked at again: the lock has waited for the votes that were being recorded.
      const withdrawn = maybeWithdrawn && ahead && (old.status === "VOTING_OPEN" || closedBySchedule) && (await nobodyVoted(tx, id));
      if (withdrawn) assigns.push("status = 'DRAFT'", "current_phase = NULL");
      // Also with a start still ahead: no read opens a VOTING_CLOSED election, and no vote is accepted before the start.
      const reopened = extended && closedBySchedule && start !== null && !withdrawn;
      if (reopened) assigns.push("status = 'VOTING_OPEN'");
      const after = { ...old, voting_end_at: end ?? old.voting_end_at, admin_closed_at: extended ? null : old.admin_closed_at };
      if (changed && autoSealIsDue(after, at) && !autoSealIsDue(old, at)) {
        throw conflict("VOTING_END_TOO_EARLY", "Akhir voting ini sudah lewat lebih dari satu jam, sehingga suara akan langsung disegel. Periksa kembali jadwalnya, atau gunakan Tutup Voting.");
      }
      const args = [...names.map((n) => values[n as keyof typeof values]), at, id];
      const row = (
        await tx.query<AdminElectionRow>(`UPDATE elections SET ${assigns.join(", ")}, updated_at = $${args.length - 1} WHERE id = $${args.length} RETURNING ${COLUMNS}`, args)
      ).rows[0];
      if (changed && ((later && old.voting_end_at) || votingWasOpened(old))) {
        await writeAudit(tx, {
          actorAccountId: actor.accountId,
          action: later ? "election.extend_voting" : "election.shorten_voting",
          entityType: "election",
          entityId: id,
          requestId: actor.requestId,
          metadata: { from: old.voting_end_at, to: end, reopened },
        });
      }
      if (withdrawn) {
        await writeAudit(tx, {
          actorAccountId: actor.accountId,
          action: "election.withdraw_opening",
          entityType: "election",
          entityId: id,
          requestId: actor.requestId,
          metadata: { from: old.status, voting_start_at: start },
        });
      }
      return row;
    }),
  );
}

export type GeneralPatch = Partial<Record<"year" | "code" | "slug" | "name" | "description" | "academic_year", string | number>>;

export async function patchGeneralInfo(id: number, patch: GeneralPatch): Promise<AdminElectionRow> {
  const names = Object.keys(patch) as (keyof GeneralPatch)[];
  const args: unknown[] = names.map((n) => patch[n]);
  args.push(now(), id);
  const assigns = [...names.map((n, i) => `${n} = $${i + 1}`), `updated_at = $${names.length + 1}`];
  return mapWriteErrors(async () => {
    const r = await query<AdminElectionRow>(
      `UPDATE elections SET ${assigns.join(", ")} WHERE id = $${args.length} AND status <> 'ARCHIVED' RETURNING ${COLUMNS}`,
      args,
    );
    if (r.rows[0]) return r.rows[0];
    await getAdminRow(id);
    throw badRequest("ELECTION_ARCHIVED", "Pemilu sudah diarsipkan.");
  });
}

export type ModeUpdate = {
  online_enabled: boolean | null;
  tps_enabled: boolean | null;
  login_url: string | null;
  max_sessions_per_voter: number | null;
  require_checkin: boolean | null;
  max_tps: number | null;
};

const STARTED: readonly ElectionStatus[] = ["VOTING_OPEN", "VOTING_CLOSED", "CLOSED", "ARCHIVED"];

export async function updateModeSettings(id: number, u: ModeUpdate): Promise<AdminElectionRow> {
  const e = await getAdminRow(id);
  if (!(u.online_enabled ?? e.online_enabled) && !(u.tps_enabled ?? e.tps_enabled)) {
    throw badRequest("INVALID_MODE_COMBINATION", "online_enabled dan tps_enabled tidak boleh keduanya false.");
  }
  const started = () => badRequest("ELECTION_ALREADY_STARTED", "Mode tidak bisa diubah karena pemilu sudah berjalan.");
  if (STARTED.includes(e.status)) throw started();
  return mapWriteErrors(async () => {
    const r = await query<AdminElectionRow>(
      `UPDATE elections SET
         online_enabled = COALESCE($2, online_enabled), tps_enabled = COALESCE($3, tps_enabled),
         online_login_url = COALESCE($4, online_login_url),
         online_max_sessions_per_voter = COALESCE($5, online_max_sessions_per_voter),
         tps_require_checkin = COALESCE($6, tps_require_checkin), tps_max = COALESCE($7, tps_max), updated_at = $8
       WHERE id = $1 AND status::text <> ALL ($9::text[]) RETURNING ${COLUMNS}`,
      [id, u.online_enabled, u.tps_enabled, u.login_url, u.max_sessions_per_voter, u.require_checkin, u.max_tps, now(), STARTED],
    );
    if (!r.rows[0]) throw started();
    return r.rows[0];
  });
}

// ------------------------------------------------------------------------------------------ open, close, archive

export type Actor = { accountId: number; requestId: string };

async function transition(
  id: number,
  actor: Actor,
  action: "open_voting" | "archive",
  apply: (tx: Tx, e: LockedElection, at: Date) => Promise<void>,
): Promise<AdminElectionRow> {
  return mapWriteErrors(() =>
    withTx(
      async (tx) => {
        const e = await lockElectionOrBusy(tx, id);
        if (!e) throw electionMissing();
        await apply(tx, e, now());
        const row = (await tx.query<AdminElectionRow>(`SELECT ${COLUMNS} FROM elections WHERE id = $1`, [id])).rows[0];
        await writeAudit(tx, {
          actorAccountId: actor.accountId,
          action: `election.${action}`,
          entityType: "election",
          entityId: id,
          requestId: actor.requestId,
          metadata: { from: e.status, to: row.status },
        });
        return row;
      },
      { retry: true },
    ),
  );
}

export function openVoting(id: number, actor: Actor) {
  return transition(id, actor, "open_voting", async (tx, e, at) => {
    if (e.sealed_at) throw electionSealed();
    if (e.status === "VOTING_OPEN") throw badRequest("ELECTION_ALREADY_OPENED", "Pemilu sudah dalam status voting terbuka.");
    if (e.status === "ARCHIVED") throw badRequest("INVALID_STATUS_CHANGE", "Status pemilu tidak dapat dibuka untuk voting.");
    if ((e.voting_start_at && at < e.voting_start_at) || (e.voting_end_at && at > e.voting_end_at)) {
      throw badRequest("ELECTION_NOT_IN_VOTING_PHASE", "Pemilu belum memasuki jadwal voting.");
    }
    await tx.query(
      `UPDATE elections SET status = 'VOTING_OPEN', current_phase = 'VOTING', voting_start_at = COALESCE(voting_start_at, $2),
         admin_closed_at = NULL, updated_at = $2 WHERE id = $1`,
      [id, at],
    );
  });
}

/**
 * Closes voting, expires every open check-in and seals, in that order, in one transaction under FOR UPDATE. A seal that
 * fails its assertions is undone and reported; voting stays closed.
 */
export async function closeVotingInTx(tx: Tx, id: number, actor: Actor): Promise<{ election: AdminElectionRow; seal: SealOutcome }> {
  const e = await lockElectionOrBusy(tx, id);
  if (!e) throw electionMissing();
  if (e.sealed_at) throw electionSealed();
  if (e.status === "VOTING_CLOSED" || e.status === "CLOSED") throw badRequest("ELECTION_ALREADY_CLOSED", "Pemilu sudah ditutup.");
  if (e.status !== "VOTING_OPEN") throw badRequest("ELECTION_NOT_OPEN", "Pemilu tidak dalam status voting terbuka.");
  const at = now();
  await tx.query(
    `UPDATE elections SET status = 'VOTING_CLOSED', current_phase = 'RECAP', voting_end_at = COALESCE(voting_end_at, $2),
       admin_closed_at = $2, updated_at = $2 WHERE id = $1`,
    [id, at],
  );
  const expired = await expireOpenCheckins(tx, id, at);
  await writeAudit(tx, {
    actorAccountId: actor.accountId,
    action: "election.close_voting",
    entityType: "election",
    entityId: id,
    requestId: actor.requestId,
    metadata: { from: e.status, to: "VOTING_CLOSED", expired_checkins: expired },
  });
  const seal = await sealInTx(tx, { ...e, status: "VOTING_CLOSED", admin_closed_at: at }, "close", actor);
  return { election: (await tx.query<AdminElectionRow>(`SELECT ${COLUMNS} FROM elections WHERE id = $1`, [id])).rows[0], seal };
}

export async function closeVoting(id: number, actor: Actor) {
  const closed = await mapWriteErrors(() => withTx((tx) => closeVotingInTx(tx, id, actor), { retry: true }));
  if (closed.seal.state === "sealed") await vacuumVotes();
  return closed;
}

/** Both states are closed ones, so `admin_closed_at` stays. Only a sealed election is archived (DEV-M2). */
export function archiveElection(id: number, actor: Actor) {
  return transition(id, actor, "archive", async (tx, e, at) => {
    if (e.status === "ARCHIVED") throw badRequest("ELECTION_ALREADY_ARCHIVED", "Pemilu sudah diarsipkan.");
    if (e.status !== "VOTING_CLOSED" && e.status !== "RECAP" && e.status !== "CLOSED") {
      throw badRequest("ELECTION_NOT_CLOSABLE", "Pemilu belum bisa diarsipkan.");
    }
    if (!e.sealed_at) throw conflict("ELECTION_NOT_SEALED", "Segel suara terlebih dahulu sebelum mengarsipkan pemilu.");
    await tx.query("UPDATE elections SET status = 'ARCHIVED', current_phase = 'RECAP', updated_at = $2 WHERE id = $1", [id, at]);
  });
}
