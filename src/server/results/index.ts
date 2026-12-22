import "server-only";
import { now } from "../clock";
import { query } from "../db";
import { notFound } from "../http/errors";
import { votingHasEnded, type VotingWindow } from "../voting/window";
import { percentage, readPublication, type CandidateVotes, type Publication } from "./publication";
import { autoSealTime, ensureSealed, lastSealFailure, sealable, type SealOutcome, type SealProblem } from "./seal";

/** The answers of the results endpoint and of the admin seal status. */
export type ResultsState = "NOT_AVAILABLE" | "FINALISING" | "UNAVAILABLE" | "WITHHELD" | "PUBLISHED";

type Row = VotingWindow & { id: number; name: string };

async function electionRow(id: number): Promise<Row> {
  const r = await query<Row>("SELECT id, name, status::text AS status, voting_start_at, voting_end_at, admin_closed_at, sealed_at FROM elections WHERE id = $1", [id]);
  if (!r.rows[0]) throw notFound("ELECTION_NOT_FOUND", "Pemilu tidak ditemukan.");
  return r.rows[0];
}

/** Seals if that is due, then reads the publication: the one entry of every endpoint that reads results. */
export async function readResults(electionId: number): Promise<{ election: Row; state: ResultsState; publication: Publication }> {
  await ensureSealed(electionId);
  const [election, publication] = [await electionRow(electionId), await readPublication(electionId)];
  const state = publication.state === "UNSEALED" ? (sealable(election, now()) ? "FINALISING" : "NOT_AVAILABLE") : publication.state;
  return { election, state, publication };
}

/** `GET /elections/{electionID}/results`. */
export async function getResults(electionId: number) {
  const { election, state, publication: p } = await readResults(electionId);
  const base = { election_id: election.id, election_name: election.name, state };
  if (p.state === "WITHHELD") return { ...base, sealed_at: p.sealedAt, total_votes: p.totalVotes };
  if (p.state !== "PUBLISHED") return base;
  const shares = (votes: readonly CandidateVotes[], total: number) => votes.map((c) => ({ ...c, percentage: percentage(c.votes, total) }));
  const share = <G extends { candidates: CandidateVotes[]; total_votes: number }>(g: G) => ({ ...g, candidates: shares(g.candidates, g.total_votes) });
  return {
    ...base,
    sealed_at: p.sealedAt,
    total_votes: p.totalVotes,
    candidates: p.candidates.map((c, i) => ({ candidate_id: c.id, number: c.number, name: c.name, votes: p.overall[i].votes, percentage: percentage(p.overall[i].votes, p.totalVotes) })),
    groups: p.groups.map(share),
    channels: p.channels?.map(share) ?? null,
  };
}

const ALERTS: Record<SealProblem | "GROUPS_UNUSABLE", string> = {
  TURNOUT_MISMATCH: "Penyegelan dibatalkan: jumlah surat suara tidak sama dengan jumlah pemilih yang tercatat sudah memilih. Suara tidak diubah.",
  TALLY_CHANGED: "Penyegelan dibatalkan: perolehan suara berubah saat surat suara diacak. Suara tidak diubah.",
  DATABASE_ERROR: "Penyegelan dibatalkan karena kesalahan basis data. Suara tidak diubah.",
  GROUPS_UNUSABLE: "Hasil tidak dapat ditampilkan: data kelompok publikasi pemilu yang sudah disegel hilang atau tidak sesuai.",
};

/** `GET /admin/elections/{electionID}/seal`: whether the votes are sealed, when they will be, and what went wrong. */
export async function getSealStatus(electionId: number) {
  const e = await electionRow(electionId);
  const at = now();
  let alert: { code: keyof typeof ALERTS; at: Date | null } | null = null;
  if (e.sealed_at) {
    if ((await readPublication(electionId)).state === "UNAVAILABLE") alert = { code: "GROUPS_UNUSABLE", at: null };
  } else if (votingHasEnded(e, at)) {
    const failure = await lastSealFailure(electionId);
    if (failure) alert = { code: failure.problem, at: failure.at };
  }
  const finalising = !e.sealed_at && sealable(e, at);
  return {
    election_id: e.id,
    state: e.sealed_at ? "SEALED" : finalising ? "FINALISING" : "NOT_ENDED",
    sealed_at: e.sealed_at,
    auto_seal_at: finalising ? await autoSealTime(electionId, e) : null,
    can_seal: finalising,
    alert: alert && { ...alert, message: ALERTS[alert.code] },
  };
}

/** The outcome of a seal as the close and seal actions answer it. */
export const toSealAnswer = (o: SealOutcome) =>
  o.state === "sealed" ? { state: "SEALED", sealed_at: o.sealedAt } : { state: "FAILED", code: o.problem, message: ALERTS[o.problem] };
