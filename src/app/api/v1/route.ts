import { ok, publicShort, route } from "@/server/http";

// Port of `GET /api/v1/` (pemira-api/cmd/api/main.go:188). Next serves it at `/api/v1`; `/api/v1/` is redirected
// there (308) by Next's trailing-slash rule, before any rewrite. Public and identical for everyone.
export const dynamic = "force-dynamic";

export const GET = route(() => ok({ message: "PEMIRA API v1" }), { cache: publicShort(60, 300) });
