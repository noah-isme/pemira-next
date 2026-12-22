import { publicShort, rawJson, route } from "@/server/http";
import { listPublicElections } from "@/server/election/public";

// Port of `GET /elections` (pemira-api/internal/election/http_handler.go ListPublic). Public; applies the
// lazy status update per listed election, each in its own short transaction.
export const dynamic = "force-dynamic";

export const GET = route(async () => rawJson(await listPublicElections()), { cache: publicShort() });
