import "server-only";
import { isQueryTimeout, type Tx } from "../db";
import { serviceUnavailable } from "../http/errors";
import { lockElectionForUpdate, type LockedElection } from "../locks";

/**
 * `lockElectionForUpdate` for an admin's action. The lock comes only when no vote is being recorded, which may take longer
 * than the query timeout while many voters send (docs/closing-voting.md). It is the first lock of the transaction, so
 * nothing was changed: 503 ELECTION_BUSY (register DEV-E5).
 */
export async function lockElectionOrBusy(tx: Tx, electionId: number): Promise<LockedElection | null> {
  try {
    return await lockElectionForUpdate(tx, electionId);
  } catch (e) {
    if (!isQueryTimeout(e)) throw e;
    throw serviceUnavailable(5, "ELECTION_BUSY", "Terlalu banyak pemilih sedang mengirim suara, sehingga perintah ini belum dijalankan.");
  }
}
