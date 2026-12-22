import { mapElectionErrors } from "@/server/election/http";
import { getCurrentElection } from "@/server/election/public";
import { publicShort, rawJson, route } from "@/server/http";

// Port of `GET /elections/current` (pemira-api/internal/election/http_handler.go GetCurrent). Public; applies
// the lazy status update in its own short transaction.
export const dynamic = "force-dynamic";

export const GET = route(
  async () => rawJson(await mapElectionErrors(getCurrentElection, "Tidak ada pemilu yang sedang berlangsung.")),
  { cache: publicShort() },
);
