# Visual parity and SSR-safety pass (plan step 9)

Date: 2026-12-20. Compared: the Vite SPA (`pemira/`, built unchanged in a scratch copy) and the Next.js app
(`pemira-next/`, `next build` + `next start`). Both were served against the **same stub API** that returns the same canned JSON.

## Result

- **Screenshots:** 52 routes x 2 viewports = 104 pairs. Before this pass, 102 were identical and 2 differed (`/panduan` at
  both widths, 8.7% / 10.2% of pixels: a CSS-order regression). After the fix, 103 are pixel-identical. The one left,
  `/voting` at desktop (0.014%), comes from a timing race in old code and changes from run to run (see Residual diffs).
- **Hydration:** 0 hydration warnings or errors. The probe loaded all 52 routes with 4 browser-storage setups (208 page
  loads) on the production build, and the 13 server-rendered routes the same way on `next dev`, which prints the
  full warnings. Before the fixes there were 2 production errors (React #418 on `/hasil`) and 9 dev warnings.
- **Prerendering:** `next build` marks every public and public-only route `○ (Static)`. The prerendered HTML holds the
  page content (it is not a loading screen). `/kandidat/detail/[id]` is `ƒ` (rendered on demand) only because of
  its dynamic segment; it is still rendered on the server. The guarded groups prerender their loading screen,
  which is intended (they render only in the browser).

## How it was measured (reproducible)

- Vite: `rsync` of `pemira/` (without `node_modules`, `dist`, `.env*`) to a scratch directory, then `pnpm install`
  and `VITE_API_BASE_URL_LOCAL=/api/v1 vite build`. It was served by a small Node server: `dist/` with fallback to
  `index.html` for unknown paths, and `/api/v1/*` proxied to the stub.
- Next.js: `rsync` of `pemira-next/` without `tests/e2e` and `tests/contract` (other steps are editing them),
  then `pnpm install` and `next build` with `GO_API_ORIGIN` set to the stub, so the `/api/v1` fallback rewrite
  points at it. Then `next start`.
- The stub API is a Node `http` server. It returns canned responses for `elections/current`, `elections`,
  phases/timeline, the candidate list and detail (3 candidates), settings, voter status and profile, TPS list and
  detail, and empty lists for users, voters and master data. Everything else gets 404 with the standard error
  envelope. `/auth/me` returns the user object without the `data` wrapper (as in step 8's checks) and
  `/auth/login` returns `tok-ADMIN`.
- Playwright drives the cached Chromium 1248 (`deviceScaleFactor` 1, locale `id-ID`, time zone `Asia/Jakarta`).
  The clock is pinned with `page.clock.setFixedTime(2026-12-02T10:00+07:00)`, and every request that does not go
  to localhost is aborted (ui-avatars, YouTube). Each shot is a full page with animations off. Viewports:
  desktop 1440x900, mobile 390x844 (`isMobile`, `hasTouch`).
- Sessions, as in step 8's scripts:
  - Voter group: `sessionStorage.currentUser` is set by an init script.
  - TPS-panel group: `localStorage.adminAuth = {accessToken: "tok-ADMIN"}`.
  - Admin group: through the `/admin/login` form, then a client-side navigation to the target route
    (`history.pushState` + `popstate` for React Router, `window.next.router.push` for Next.js). This is needed
    because the legacy admin guard still bounces a deep link while the profile request is in flight (step 23).
    The same sequence is run in both apps.
- Diff: `pixelmatch` (threshold 0.1), installed in the scratch directory only. When heights differ, the smaller
  image is padded with magenta, which counts as a difference. ratio = differing pixels / pixels of the larger canvas.
- Hydration probe: every route is loaded with 4 storage setups:
  - none
  - voter session
  - admin token
  - all of the above plus `localStorage['pemira-branding']`

  Console messages and page errors are matched against
  `hydrat|did not match|server rendered|switched to client rendering|Minified React error #418/419/421/422/423/425`.

## Fixes made

1. **CSS-order regression on `/panduan`** (`src/views/Panduan.tsx`). In the Vite build, `StagesSection.css` sat in a
   shared chunk (it is shared with the landing page) that loaded *before* the page's own CSS. So `Guide.css` (from
   `FlowGuide`) won the cascade on the selectors both files define (`.step-grid`, `.step-card`, ...). Next.js orders
   stylesheets by import order, and the view imported `StagesSection.css` last, so the Stages rules won: cards were
   taller and the page was 110 px (desktop) / 184 px (mobile) longer. Fix: import `StagesSection.css` before
   `FlowGuide`. No CSS rule changed. Diff: 8.7% to 0 (desktop), 10.2% to 0 (mobile).
2. **Global stylesheet order** (`src/app/layout.tsx`, `src/app/providers.tsx`). Vite's entry CSS was `index.css`,
   `Toast.css`, `Popup.css`, `App.css`, because `App.tsx` imports the provider modules before `./App.css`. Next.js
   emitted `index.css`, `App.css`, `Popup.css`, `Toast.css`. The layout now imports `Providers` before `App.css`, and
   `providers.tsx` imports Toast before Popup (the provider nesting is unchanged). The emitted order now matches Vite
   (checked in the served `<link rel="stylesheet">` list). Today these files share no selectors or keyframe names,
   so this changed no pixels; it keeps the cascade equal if they ever do.
3. **Landing-page CSS on every route** (`src/app/not-found.tsx`). The root `not-found` boundary is part of every
   route's tree. Its static `import LandingPage` put the landing stylesheets (Hero, Stages, VotingMode, ...) in the
   CSS of *every* page, which Vite never loaded outside `/`. It now uses `next/dynamic(() => import(LandingPage))`
   (still rendered on the server), so those stylesheets load only when the boundary renders.
   Unknown URLs still render the landing page with status 404.
4. **Hydration mismatch from the voter session** (`src/hooks/useVotingSession.ts`). The hook read `sessionStorage` in
   its `useState` initialiser, so on server-rendered pages the hydration pass rendered signed in while the HTML was
   prerendered signed out. With a voter session, `/hasil` threw React #418 (text mismatch in `PageHeader`). The hook
   now hides the stored session until hydration is over (`useIsClient`, a `useSyncExternalStore` with a `false`
   server snapshot). Pages that mount after hydration (the client-only groups, client-side navigations) still get
   the session on their first render, so guard behaviour and the guard tests are unchanged.
   Side effect: on `/`, `CandidatesPreview` now fetches without the token first and again with it once hydration
   is done (its effect depends on `session?.accessToken`).
5. **Attribute mismatch from stored branding** (`src/components/shared/PemiraLogos.tsx`). It read
   `localStorage['pemira-branding']` during render. If branding was stored, the logo `<img src>` differed from the
   server HTML on most of the server-rendered pages. React does not patch attribute mismatches in production, so the stale server
   logo stayed. It now reads the stored logos only after hydration (`useMemo` keyed on `useIsClient()`).

## SSR safety

- **Module-scope browser globals:** none. A TypeScript-AST scan of `src/**` for `window`, `document`, `navigator`,
  `localStorage`, `sessionStorage`, `location`, ... outside any function found only object property keys
  (`location:` in `data/monitoring.ts`). Render-time reads that are not guarded are fixed above (4, 5) or live in
  client-only groups.
- **Camera / QR / signature views:** the 9 pages whose view imports `@zxing/library`, `qrcode.react` or
  `react-signature-canvas` now load that view with `next/dynamic(..., { ssr: false })`. The fallback is the
  `<LoadingScreen />` the SPA's lazy routes showed. Pages:
  - voter group: `/dashboard`, `/voting`, `/voting-tps/scanner`, `/voting-tps/scan-candidate`
  - admin group: `/admin/kandidat`, `/admin/kandidat/[id]/preview`, `/admin/tps/[id]`, `/admin/tps/panel`
  - TPS-panel group: `/tps-panel/scan-qr`

  These libraries are therefore never evaluated on the server, not even at import during prerendering.
  `src/views/Register.tsx` (uses zxing) is not routed (dead code; `/register` renders `RegisterNew`).
  `src/router/__tests__/routeManifest.test.ts` now accepts `import('@/views/X')` as well as `from '@/views/X'`.

## Per-route diff ratios

"Before" is the Next.js build at the start of this step and "after" is the final build. The Vite screenshots are
the same set for both.

| # | Route | Group | Desktop before | Desktop after | Mobile before | Mobile after | Rendered as |
|---|---|---|---|---|---|---|---|
| 1 | `/` | public | 0 | 0 | 0 | 0 | itself |
| 2 | `/panduan` | public | 8.691% | 0 | 10.181% | 0 | itself |
| 3 | `/demo` (removed in step 34) | public-only | 0 | 0 | 0 | 0 | itself |
| 4 | `/login` | public-only | 0 | 0 | 0 | 0 | itself |
| 5 | `/reset-password` | public-only | 0 | 0 | 0 | 0 | itself |
| 6 | `/register` | public-only | 0 | 0 | 0 | 0 | itself |
| 7 | `/admin/login` | public | 0 | 0 | 0 | 0 | itself |
| 8 | `/dashboard` | voter | 0 | 0 | 0 | 0 | itself |
| 9 | `/dashboard/riwayat` | voter | 0 | 0 | 0 | 0 | itself |
| 10 | `/dashboard/kandidat` | voter | 0 | 0 | 0 | 0 | itself |
| 11 | `/dashboard/kandidat/detail/:id` | voter | 0 | 0 | 0 | 0 | itself |
| 12 | `/dashboard/bantuan` | voter | 0 | 0 | 0 | 0 | itself |
| 13 | `/dashboard/profil` | voter | 0 | 0 | 0 | 0 | itself |
| 14 | `/kandidat` | public | 0 | 0 | 0 | 0 | itself |
| 15 | `/kandidat/detail/:id` | public | 0 | 0 | 0 | 0 | itself |
| 16 | `/voting` | voter | 0 | 0.014% | 0 | 0 | itself |
| 17 | `/voting-tps` | voter | 0 | 0 | 0 | 0 | itself |
| 18 | `/voting-tps/scanner` | voter | 0 | 0 | 0 | 0 | itself |
| 19 | `/voting-tps/validate` | voter | 0 | 0 | 0 | 0 | redirect to `/voting-tps` (both apps) |
| 20 | `/voting-tps/vote` | voter | 0 | 0 | 0 | 0 | redirect to `/voting-tps` (both apps) |
| 21 | `/voting-tps/scan-candidate` | voter | 0 | 0 | 0 | 0 | itself |
| 22 | `/voting-tps/success` | voter | 0 | 0 | 0 | 0 | redirect to `/dashboard` (both apps) |
| 23 | `/hasil` | public | 0 | 0 | 0 | 0 | itself |
| 24 | `/tps-panel` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 25 | `/tps-panel/riwayat` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 26 | `/tps-panel/mode-voting` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 27 | `/tps-panel/scan-qr` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 28 | `/tps-panel/checkin-success` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 29 | `/tps-panel/detail/:id` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 30 | `/tps-panel/settings` | tps-panel | 0 | 0 | 0 | 0 | itself |
| 31 | `/admin/tps/panel` | admin | 0 | 0 | 0 | 0 | itself |
| 32 | `/admin` | admin | 0 | 0 | 0 | 0 | itself |
| 33 | `/admin/kandidat` | admin | 0 | 0 | 0 | 0 | itself |
| 34 | `/admin/kandidat/tambah` | admin | 0 | 0 | 0 | 0 | itself |
| 35 | `/admin/kandidat/:id/edit` | admin | 0 | 0 | 0 | 0 | itself |
| 36 | `/admin/kandidat/:id/preview` | admin | 0 | 0 | 0 | 0 | itself |
| 37 | `/admin/pengaturan` | admin | 0 | 0 | 0 | 0 | itself |
| 38 | `/admin/pengaturan/panduan` | admin | 0 | 0 | 0 | 0 | itself |
| 39 | `/admin/monitoring` | admin | 0 | 0 | 0 | 0 | itself |
| 40 | `/admin/tps` | admin | 0 | 0 | 0 | 0 | itself |
| 41 | `/admin/tps/tambah` | admin | 0 | 0 | 0 | 0 | itself |
| 42 | `/admin/tps/:id/edit` | admin | 0 | 0 | 0 | 0 | itself |
| 43 | `/admin/tps/:id` | admin | 0 | 0 | 0 | 0 | itself |
| 44 | `/admin/dpt` | admin | 0 | 0 | 0 | 0 | itself |
| 45 | `/admin/dpt/import` | admin | 0 | 0 | 0 | 0 | itself |
| 46 | `/admin/dpt/tambah` | admin | 0 | 0 | 0 | 0 | itself |
| 47 | `/admin/dpt/:id/edit` | admin | 0 | 0 | 0 | 0 | itself |
| 48 | `/admin/dpt/:id` | admin | 0 | 0 | 0 | 0 | itself |
| 49 | `/admin/users` | admin | 0 | 0 | 0 | 0 | itself |
| 50 | `/jadwal` | public | 0 | 0 | 0 | 0 | itself |
| 51 | `/tentang` | public | 0 | 0 | 0 | 0 | itself |
| 52 | `/kontak` | public | 0 | 0 | 0 | 0 | itself |

## Residual diffs and caveats

- **`/voting` (desktop 0.014% in the final run; earlier runs: 0.028% desktop, or 0.045% mobile).** This is the alt
  text of a broken candidate image, painted in some runs and not in others, in either app. Cause: an old bug in
  `src/views/VotingOnline.tsx:423-427`. The `onError` handler sets `src` to the same ui-avatars URL, so when the
  image host cannot be reached it retries forever (about 15,000 failed requests per page load in both apps). Whether
  the alt text is visible when the screenshot is taken is a race. A Vite-vs-Vite repeat run shows the same flicker.
  Not fixed here (behaviour change, outside the scope of this step).
- **Redirects:** 3 routes redirect the same way in both apps with the stub data, so their screenshots show the
  redirect target, not their own page:
  - `/voting-tps/validate` and `/voting-tps/vote` redirect to `/voting-tps` (no TPS check-in state)
  - `/voting-tps/success` redirects to `/dashboard`
- **Data coverage:** pages whose endpoints the stub does not serve (admin dashboard, monitoring, branding, QR codes,
  history) render their empty or error state in both apps. Parity is proven for those states and for the stub data,
  not for every data shape.
- **Scope of the shots:** they are deep-link loads (plus login and one client-side navigation for admin). In both
  apps, stylesheets pile up across client-side navigations. The order in which they pile up can differ (Vite: chunk
  load order; Next.js: React stylesheet precedence), so a page reached after visiting another page could still
  cascade differently when two route stylesheets define the same selector. This was not seen in these runs.
  Making the route stylesheets independent of order (scoping or CSS Modules) is a later clean-up, not a parity fix.
- **Console noise, the same in both apps and not hydration related:**
  - 404s for endpoints the stub does not serve, and the app's own "Failed to load ..." logs for them
  - camera `NotAllowedError` on the scanner pages (headless browser, no camera)
  - the `/voting` retry loop above
  - once on `/kontak`, Chrome warned "preloaded but not used" for landing CSS. That was before fix 3 and was not
    seen after it.
