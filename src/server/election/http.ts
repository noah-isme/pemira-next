import "server-only";
import { badRequest, notFound } from "../http";
import { parsePositiveId } from "../params";
import { ElectionNotFoundError } from "./public";

/** Go's `parseInt64Param` + `electionID <= 0` check of internal/election/http_handler.go. */
export function electionIdParam(v: string | string[] | undefined): number {
  const id = parsePositiveId(v);
  if (id === null) throw badRequest("VALIDATION_ERROR", "electionID tidak valid.");
  return id;
}

/** Domain errors of the public election reads to Go's envelopes; anything else is rethrown (500). */
export async function mapElectionErrors<T>(fn: () => Promise<T>, notFoundMessage = "Pemilu tidak ditemukan."): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ElectionNotFoundError) throw notFound("ELECTION_NOT_FOUND", notFoundMessage);
    throw e;
  }
}
