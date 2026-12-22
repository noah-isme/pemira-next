import "server-only";
import { badRequest, notFound } from "../http";
import { parsePositiveId } from "../params";
import { CandidateMediaNotFoundError, CandidateNotFoundError } from "./public";

/** Go's `parseIDParam` + `<= 0` check of internal/candidate/http_handler.go (code INVALID_REQUEST). */
export function idParam(v: string | string[] | undefined, name: "electionID" | "candidateID"): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest("INVALID_REQUEST", `${name} tidak valid.`);
  return id;
}

/** Go's candidate `handleError`: not found and not published share one 404. */
export async function mapCandidateErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof CandidateNotFoundError) throw notFound("NOT_FOUND", "Kandidat tidak ditemukan untuk pemilu ini.");
    if (e instanceof CandidateMediaNotFoundError) throw notFound("MEDIA_NOT_FOUND", "Foto profil tidak ditemukan.");
    throw e;
  }
}
