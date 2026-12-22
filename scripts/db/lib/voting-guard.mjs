// The refusal rules of db:reset:remote and test:pooler (plan step 12). The rules themselves are in
// src/server/preview/voting-rules.mjs, because the deployed preview route applies the same ones (step 18).
import { readVotingState, votingRefusals } from "../../../src/server/preview/voting-rules.mjs";
import { RefusedError } from "./remote-cli.mjs";

export { AUTO_OPEN_STATUSES, readVotingState, votingRefusals } from "../../../src/server/preview/voting-rules.mjs";

/** @typedef {import("../../../src/server/preview/voting-rules.mjs").Queryable} Queryable */

/**
 * @param {Queryable} db
 * @param {{ what: string, override?: boolean, hint?: string }} o override: the command's second explicit flag
 * @returns {Promise<string[]>} the reasons that were overridden (empty when there were none)
 */
export async function assertNoVoting(db, { what, override = false, hint = "" }) {
  const reasons = votingRefusals(await readVotingState(db));
  if (reasons.length > 0 && !override) throw new RefusedError(`will not ${what}: ${reasons.join("; ")}${hint ? `. ${hint}` : ""}`);
  return reasons;
}
