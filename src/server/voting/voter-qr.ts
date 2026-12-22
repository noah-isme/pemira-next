import "server-only";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { now } from "../clock";
import { query, type Tx } from "../db";
import { getCurrentElection } from "../election/public";
import { badRequest, conflict, forbidden } from "../http/errors";
import { votingHasEnded, votingIsOpen } from "./window";

/**
 * The voter QR (docs/tps-flow.md section 3): the one place that builds the payload the dashboard shows and parses
 * the one an operator scans.
 *
 *   PEMIRA|V1|<election_id>|<voter_id>|<exp_unix>|<mac>
 *   mac = base32(HMAC-SHA256(voter_tps_qr.secret, "V1|<election_id>|<voter_id>|<exp_unix>")), first 26 characters
 */
export const VOTER_QR_LIFETIME_SECONDS = 120;
export const VOTER_QR_REFRESH_SECONDS = 90;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const MAC_LENGTH = 26;

function macOf(secret: string, signed: string): string {
  const digest = createHmac("sha256", secret).update(signed).digest();
  let bits = "";
  for (const byte of digest) bits += byte.toString(2).padStart(8, "0");
  let out = "";
  for (let i = 0; i < MAC_LENGTH; i++) out += BASE32[parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return out;
}

const newSecret = () => randomBytes(32).toString("base64url");
const unixSeconds = (d: Date) => Math.floor(d.getTime() / 1000);

export function buildVoterQr(electionId: number, voterId: number, secret: string, expUnix: number): string {
  const signed = `V1|${electionId}|${voterId}|${expUnix}`;
  return `PEMIRA|${signed}|${macOf(secret, signed)}`;
}

/** The current election, if this voter may show a QR in it now; otherwise the refusal the dashboard explains. */
async function openElectionFor(voterId: number): Promise<{ electionId: number; secret: string | null }> {
  const election = await getCurrentElection();
  const vs = (
    await query<{ is_eligible: boolean; has_voted: boolean; secret: string | null }>(
      `SELECT vs.is_eligible, vs.has_voted, q.secret
         FROM voter_status vs
         LEFT JOIN voter_tps_qr q ON q.election_id = vs.election_id AND q.voter_id = vs.voter_id
        WHERE vs.election_id = $1 AND vs.voter_id = $2`,
      [election.id, voterId],
    )
  ).rows[0];
  if (!vs?.is_eligible) throw forbidden("NOT_ELIGIBLE", "Anda tidak terdaftar sebagai pemilih pada pemilu ini.");
  if (vs.has_voted) throw conflict("ALREADY_VOTED", "Anda sudah memberikan suara pada pemilu ini.");
  const window = { status: election.status, voting_start_at: election.voting_start_at ?? null, voting_end_at: election.voting_end_at ?? null };
  if (votingHasEnded(window, now())) throw conflict("VOTING_CLOSED", "Pemungutan suara sudah ditutup.");
  if (!votingIsOpen(window, now())) throw conflict("VOTING_NOT_OPEN", "Pemungutan suara belum dibuka.");
  if (!election.tps_enabled) throw conflict("TPS_NOT_ENABLED", "Pemilu ini tidak menyediakan pemungutan suara di TPS.");
  return { electionId: election.id, secret: vs.secret };
}

export type IssuedVoterQr = {
  election_id: number;
  payload: string;
  issued_at: Date;
  expires_at: Date;
  refresh_after_seconds: number;
  server_now: Date;
};

/** `GET /voters/me/tps/qr`. The secret is created on the first issue; two first issues at once agree on one. */
export async function issueVoterQr(voterId: number): Promise<IssuedVoterQr> {
  const { electionId, secret: known } = await openElectionFor(voterId);
  const secret =
    known ??
    (
      await query<{ secret: string }>(
        `INSERT INTO voter_tps_qr (election_id, voter_id, secret, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (election_id, voter_id) DO UPDATE SET secret = voter_tps_qr.secret RETURNING secret`,
        [electionId, voterId, newSecret(), now()],
      )
    ).rows[0].secret;
  const at = now();
  const exp = unixSeconds(at) + VOTER_QR_LIFETIME_SECONDS;
  return {
    election_id: electionId,
    payload: buildVoterQr(electionId, voterId, secret, exp),
    issued_at: at,
    expires_at: new Date(exp * 1000),
    refresh_after_seconds: VOTER_QR_REFRESH_SECONDS,
    server_now: at,
  };
}

/** `POST /voters/me/tps/qr/rotate`: a new secret, so every payload issued before is refused from now on. */
export async function rotateVoterQr(voterId: number): Promise<{ rotated_at: Date }> {
  const { electionId } = await openElectionFor(voterId);
  const at = now();
  await query(
    `INSERT INTO voter_tps_qr (election_id, voter_id, secret, created_at, rotated_at) VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (election_id, voter_id) DO UPDATE SET secret = EXCLUDED.secret, rotated_at = EXCLUDED.rotated_at`,
    [electionId, voterId, newSecret(), at],
  );
  return { rotated_at: at };
}

const qrInvalid = () => badRequest("QR_INVALID", "Kode QR tidak dikenali.");

/**
 * The voter named by a scanned payload, for the operator scan (step 31). Refuses a station QR, a payload of another
 * election, one whose mac does not match the voter's current secret, and one past its lifetime. Reads one row, on
 * the pool or in the caller's transaction.
 */
export async function verifyVoterQr(payload: string, electionId: number, tx?: Tx): Promise<{ voterId: number }> {
  if (payload.startsWith("PEMIRA|S1|")) throw badRequest("QR_WRONG_KIND", "Ini QR TPS, bukan QR pemilih.");
  const m = /^PEMIRA\|V1\|([1-9]\d{0,14})\|([1-9]\d{0,14})\|(\d{1,12})\|([A-Z2-7]{26})$/.exec(payload);
  if (!m || Number(m[1]) !== electionId) throw qrInvalid();
  const voterId = Number(m[2]);
  const exp = Number(m[3]);
  const sql = "SELECT secret FROM voter_tps_qr WHERE election_id = $1 AND voter_id = $2";
  const row = (await (tx ? tx.query<{ secret: string }>(sql, [electionId, voterId]) : query<{ secret: string }>(sql, [electionId, voterId]))).rows[0];
  if (!row || !timingSafeEqual(Buffer.from(m[4]), Buffer.from(macOf(row.secret, `V1|${electionId}|${voterId}|${m[3]}`)))) throw qrInvalid();
  const left = exp - now().getTime() / 1000;
  if (left <= 0) throw badRequest("QR_EXPIRED", "Kode QR sudah kedaluwarsa. Muat ulang QR pemilih.");
  if (left > VOTER_QR_LIFETIME_SECONDS) throw qrInvalid();
  return { voterId };
}
