import { assertCronSecret, runDailyTasks } from "@/server/cron";
import { rawJson, route } from "@/server/http";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/cron/daily, called by Vercel Cron with `Authorization: Bearer $CRON_SECRET`. A backstop, safe to run at any
 * time and more than once. 500 when a task failed, so that the run shows as failed in Vercel; the others still ran.
 */
export const GET = route(async (req) => {
  assertCronSecret(req);
  const { ok, tasks } = await runDailyTasks();
  return rawJson({ success: ok, data: tasks }, ok ? 200 : 500);
});
