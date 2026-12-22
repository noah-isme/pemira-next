import { notFound, ok, route } from "@/server/http";
import { previewCheckSecret, runPreviewChecks } from "@/server/preview/checks";

export const dynamic = "force-dynamic";
/** Normally under 15 s; long enough for a slow pooler, whose statements time out one by one. */
export const maxDuration = 120;

/**
 * POST /api/preview/checks with `Authorization: Bearer $PREVIEW_CHECK_SECRET` (plan step 18, docs/vercel-setup.md).
 * In this order: 404 unless the deployment is a preview with that secret set; 401 without it; 409 while any vote row
 * exists or any election has voting open. Answers 200 when the checks ran: `ok` says whether every case passed.
 */
export const POST = route(async () => ok(await runPreviewChecks()), { bearerOnly: previewCheckSecret });

// Next would answer 405, or 204 to OPTIONS, and so show in production that the route exists. HEAD follows GET.
const nothing = route(
  () => {
    throw notFound();
  },
  { bearerOnly: previewCheckSecret },
);
export { nothing as GET, nothing as PUT, nothing as PATCH, nothing as DELETE, nothing as OPTIONS };
