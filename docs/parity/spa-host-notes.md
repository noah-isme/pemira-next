> **Superseded in part by plan step 8:** the SPA host page, `spa-client.tsx`, `App.tsx` and the SPA fallback rewrite are gone. Every URL now has an App Router page under `src/app/(group)/...` (manifest: `src/router/routes.ts`); unknown URLs render the landing page via `src/app/not-found.tsx` (status 404). The `/api/v1` Go fallback rewrite remains.

# SPA host notes (plan step 5)

The Vite SPA from `pemira/src/**` and `pemira/public/**` is hosted unchanged inside Next.js.

> Historical: plan step 16 removed the Go rewrite, `GO_API_ORIGIN` and `tests/rewrite-precedence/`.

## How it is wired

- `src/app/layout.tsx`: metadata, icons, manifest, viewport and theme colour ported from `pemira/index.html`;
  imports `src/index.css` (the old `main.tsx` entry import). Body keeps `<div id="root">`.
- `src/app/page.tsx` + `src/app/spa-client.tsx`: client-only host (`next/dynamic(() => import("../App"), { ssr: false })`
  inside `StrictMode`, as the old `main.tsx` did). `BrowserRouter` still owns in-app routing.
- `next.config.ts` `rewrites().fallback`, in order:
  1. `/api/v1/:path*` -> `${GO_API_ORIGIN}/api/v1/:path*`, only when `GO_API_ORIGIN` is set (strangler; dev/staging only).
  2. `/:path((?!api(?:/|$)).+)` -> `/` (SPA deep links; replaces `pemira/vercel.json` `"/.*" -> "/index.html"`).
  Fallback rewrites run after public files, static and dynamic routes, so a ported Route Handler wins.
  Proven by `pnpm test:rewrite` (`tests/rewrite-precedence/`).
- `GO_API_ORIGIN` is read when the rewrite table is built (`next build`), so it must be set at build time.
- `src/config/env.ts`: `API_BASE_URL` is always `/api/v1` (same origin; `VITE_API_BASE_URL[_LOCAL]` dropped, they
  pointed the browser cross-origin at `localhost:8080`). `VITE_ELECTION_ID` -> `NEXT_PUBLIC_ELECTION_ID` (default 1),
  `VITE_FALLBACK_VOTING_START` -> `NEXT_PUBLIC_FALLBACK_VOTING_START` (used by `src/components/HeroSection.tsx`).

## Deviations from a verbatim copy

- No `[[...slug]]` catch-all page (the plan's wording / Vite migration guide). A root optional catch-all is a
  dynamic route and shadows the `/api/v1` fallback rewrite (verified: `/api/v1/elections/current` returned the SPA
  HTML). The static root page plus a SPA fallback rewrite gives the same deep-link behaviour.
- `src/pages/` renamed to `src/views/` (Next.js reserves `src/pages` for the Pages Router and tried to prerender
  every legacy page). Only `src/router/routes.ts` imports changed. Later plan steps that cite
  `pemira-next/src/pages/...` mean `src/views/...`.
- `src/main.tsx` (Vite entry) not copied over; replaced by the layout + host page.
- `src/app/favicon.ico` (scaffold default) removed; `public/favicon.ico` from the SPA is used.
- `src/types/legacy-global-jsx.d.ts`: re-declares the global `JSX` namespace (removed in `@types/react` 19).
- Pre-existing type errors (the Vite build never ran `tsc`): 19 files carry a `// @ts-nocheck` header with a
  pointer here: components/TPSPanelVerificationPanel, data/candidateAdmin, data/tpsPanel, hooks/useAdminDashboardData,
  hooks/useMonitoringLive, services/adminDpt, views/{AdminCandidateForm, AdminDPTDetail, AdminDPTList,
  DashboardPemilihHiFi, LoginMahasiswa, Register, TPSPanelHistory, TPSQRScanner, TPSScanner, TPSSuccess,
  TPSValidation, TPSVoting, VoterQRScanner}. Remove each header when the file is ported.
- ESLint: a legacy override block in `eslint.config.mjs` relaxes rules to what `pemira/eslint.config.js` enforced
  (unused vars downgraded to warn because the copy already violated them).

## Pre-existing bugs found (not fixed, behaviour kept)

- `src/hooks/useAdminDashboardData.ts:~233`: `participationStats` is undefined -> ReferenceError when the snapshot
  has no `participation.total_eligible`.
- `src/views/AdminDPTDetail.tsx:45,51`: `showToast.success(...)` but `showToast` is a function -> TypeError
  (handlers are currently unused).
- `src/services/adminDpt.ts:279`: type `ElectionVoterStatus` not imported (type-only, no runtime effect).
- Some pages load images from `ui-avatars.com` and embed YouTube (cross-origin assets, not API calls).
