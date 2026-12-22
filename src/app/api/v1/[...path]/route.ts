import { applyCachePolicy, notFound, PRIVATE, requestIdOf, toErrorResponse } from "@/server/http";

// Every `/api/v1` path without a handler of its own answers the JSON error envelope instead of Next's HTML 404 page
// (plan step 34). The Go routes that are not ported on purpose are listed in docs/parity/not-ported.md. Next prefers
// any more specific route, and answers 405 itself for a known path with a method it does not export.
export const dynamic = "force-dynamic";

// Not wrapped in `route()`: its origin check would answer 403 to a POST without `Origin`, and there is nothing here to
// protect.
const unknownPath = (req: Request): Response => {
  const requestId = requestIdOf(req);
  const res = toErrorResponse(notFound(), requestId);
  res.headers.set("X-Request-Id", requestId);
  return applyCachePolicy(res, PRIVATE, req);
};

export const GET = unknownPath;
export const POST = unknownPath;
export const PUT = unknownPath;
export const PATCH = unknownPath;
export const DELETE = unknownPath;
