/** Driving the station flow (plan step 31) over the API, at the two stations of the target seed's open election 1. */
import { TARGET_SEED } from "../../contract/seed/target";
import { sessionCookie } from "./session";
import { api, key } from "./voting";

export const P = (tpsId = 1, electionId = 1) => `/admin/elections/${electionId}/tps/${tpsId}`;
/** What the seed's station posters show. */
export const poster = (tpsId = 1) => `PEMIRA|S1|TPS-0${tpsId}|fixture-tps-qr-secret-000000000${tpsId}`;

export const scanStation = (cookie: string, tpsId = 1) => api(cookie, "POST", "/tps/checkin/scan", { qr_payload: poster(tpsId) });
export const cancelOwn = (cookie: string, id: number) => api(cookie, "POST", "/tps/checkin/cancel", { checkin_id: id });
export const status = async (cookie: string) => (await api(cookie, "GET", "/voting/tps/status")).body.data;
export const voterQr = async (cookie: string): Promise<string> => (await api(cookie, "GET", "/voters/me/tps/qr")).body.data.payload;
export const scanVoter = (operator: string, payload: string, tpsId = 1) => api(operator, "POST", `${P(tpsId)}/checkin/scan`, { qr_payload: payload });
export const manual = (operator: string, nim: string, tpsId = 1) => api(operator, "POST", `${P(tpsId)}/checkin/manual`, { nim });
export const act = (operator: string, id: number, action: "approve" | "reject" | "cancel", tpsId = 1) =>
  api(operator, "POST", `${P(tpsId)}/checkins/${id}/${action}`, action === "reject" ? { reason: "Identitas tidak sesuai" } : undefined);
export const castTps = (cookie: string, candidateId: number, k: string | null = key()) =>
  api(cookie, "POST", "/voting/tps/cast", { candidate_id: candidateId }, k === null ? {} : { "idempotency-key": k });

/** The operator of station 2 (the seed has only station 1's). */
export async function secondOperator(tpsId = 2, username = `operator.tps${tpsId}.uji`): Promise<{ id: number; cookie: string }> {
  const { query } = await import("@/server/db");
  const id = (
    await query<{ id: number }>("INSERT INTO user_accounts (username, full_name, role, is_active, tps_id, activated_at) VALUES ($1, 'Operator Uji', 'TPS_OPERATOR', true, $2, now()) RETURNING id", [username, tpsId])
  ).rows[0].id;
  return { id, cookie: await sessionCookie(id) };
}

export const OPERATOR = { accountId: TARGET_SEED.accounts.TPS_OPERATOR.id, requestId: "tps-test" };

export type StoredCheckin = Record<string, unknown> & { status: string; ended_at: Date | null; expires_at: Date };
export async function stored(id: number): Promise<StoredCheckin> {
  const { query } = await import("@/server/db");
  return (await query<StoredCheckin>("SELECT *, status::text AS status FROM tps_checkins WHERE id = $1", [id])).rows[0];
}
