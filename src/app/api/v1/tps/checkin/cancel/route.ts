import { requireAuth } from "@/server/auth/require-auth";
import { int, readBody } from "@/server/election/admin-http";
import { ok, route, unprocessable } from "@/server/http";
import { cancelByVoter } from "@/server/tps/checkin";
import { requireVoterId } from "@/server/voter/http";

export const dynamic = "force-dynamic";

/** POST /api/v1/tps/checkin/cancel: the voter withdraws their own check-in (T6, T7). */
export const POST = route(
  async (req, { requestId }) => {
    const me = await requireAuth(req);
    const voterId = requireVoterId(me, "Akses ditolak. Hanya untuk pemilih.");
    const id = int(await readBody(req), "checkin_id");
    if (id === null || id <= 0) throw unprocessable("VALIDATION_ERROR", "checkin_id wajib diisi.");
    return ok({ checkin: await cancelByVoter(id, voterId, { accountId: me.accountId, requestId }) });
  },
  { audit5xx: "tps.checkin.cancel" },
);
