import "server-only";
import { lazyTransition, type ElectionStatus } from "../election/phase";

/** When votes are accepted, as pure functions of an election row and an instant (plan "In the vote engine"). */
export type VotingWindow = {
  status: string;
  voting_start_at: Date | null;
  voting_end_at: Date | null;
  admin_closed_at?: Date | null;
  sealed_at?: Date | null;
};

const ENDED: readonly string[] = ["VOTING_CLOSED", "CLOSED", "RECAP", "ARCHIVED"];

/** The status says voting is over, or the end time has passed (inclusive), whatever the status still says. */
export const votingHasEnded = (e: VotingWindow, at: Date): boolean =>
  ENDED.includes(e.status) || !!e.admin_closed_at || !!e.sealed_at || (e.voting_end_at !== null && at.getTime() >= e.voting_end_at.getTime());

/** Votes are accepted: the election is open, its start (if any) has come and it has not ended. */
export const votingIsOpen = (e: VotingWindow, at: Date): boolean =>
  e.status === "VOTING_OPEN" && !votingHasEnded(e, at) && (e.voting_start_at === null || at.getTime() >= e.voting_start_at.getTime());

/** The scheduled start has come but no read has yet moved the stored status to VOTING_OPEN. */
export const openingIsDue = (e: VotingWindow, at: Date): boolean => lazyTransition({ ...e, status: e.status as ElectionStatus }, at)?.to === "VOTING_OPEN";
