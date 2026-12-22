import { ok, route } from "@/server/http";

// Port of `GET /health` (pemira-api/cmd/api/main.go:176): liveness only, like Go (no database round trip).
export const dynamic = "force-dynamic";

export const GET = route(() => ok({ status: "ok" }));
