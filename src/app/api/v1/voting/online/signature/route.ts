import { requireAuth } from "@/server/auth/require-auth";
import { ok, route, unprocessable } from "@/server/http";
import { readVotingBody, requireIds, requireVotingVoter } from "@/server/voting/http";
import { decodeSignature, MAX_SIGNATURE_BODY_BYTES, saveSignature } from "@/server/voting/signature";

export const dynamic = "force-dynamic";

const REQUIRED = "election_id dan signature wajib diisi.";

/** POST /api/v1/voting/online/signature { election_id, signature: PNG data URL or base64 }, after an online vote. */
export const POST = route(
  async (req) => {
    const voterId = requireVotingVoter(await requireAuth(req));
    const body = await readVotingBody(req, MAX_SIGNATURE_BODY_BYTES);
    const { election_id } = requireIds(body, ["election_id"], REQUIRED);
    if (typeof body.signature !== "string" || !body.signature.trim()) throw unprocessable("VALIDATION_ERROR", REQUIRED);
    await saveSignature(election_id, voterId, decodeSignature(body.signature));
    return ok({ message: "Tanda tangan digital berhasil disimpan." });
  },
  { audit5xx: "voting.online_signature" },
);
