# react-router-dom 7 to Next.js compat: gaps

Module: `src/router/compat.tsx` (client only). Old-code paths are relative to `pemira/src`.
Counts come from grep of the old frontend (non-test code).

## Surface actually used (in the old code)

| API | Usage | Compat |
|---|---|---|
| `useNavigate` | 40+ files; string targets only; `{replace:true}` 13x; `{state}` 3x | yes |
| `useParams<{id}>` | 9 files (e.g. `pages/AdminTPSDetail.tsx:12`, `DetailKandidat.tsx:43`) | yes |
| `useSearchParams` (read only, `.get('tpsId')`) | `TPSQRScanner.tsx:12`, `TPSPanelDashboard.tsx:24`, `AdminTPSPanel.tsx:24` | yes; setter also implemented (unused) |
| `useLocation` | `.pathname` in `AdminLayout.tsx:23`, `DashboardFooter.tsx:7`, `DetailKandidat.tsx:42`; `.state` in `AdminDPTList.tsx:37,59-64` | yes |
| `Link` (`to`, `className`, `key`) | `AdminDashboard.tsx:269,288,299`, `VotingOnline.tsx:339,461,582`, `AdminCandidateForm.tsx:670`, `AdminLayout.tsx:43,97` | yes |
| `Navigate` (`to`, `replace`) | 11 sites: guards `router/ProtectedRoute.tsx:14`, `PublicOnlyRoute.tsx:14`, `AdminProtectedRoute.tsx:17`, plus `TPSSuccess:39`, `TPSScanner:123`, `VotingTPS:12`, `TPSValidation:56`, `TPSVoting:44`, `VotingOnline:314` | yes |
| `BrowserRouter`, `Routes`, `Route` | `App.tsx:2,27-41` only | no: step 8 replaces with file routes |
| `MemoryRouter` | `router/__tests__/routeGuards.test.tsx:2` only | no: tests move to mocking `next/navigation` |
| `NavLink`, `Outlet`, `useMatch`, `useRoutes`, `useLocation().hash/key`, `navigate(-1)`, `setSearchParams` | 0 uses | `navigate(n)` and `setSearchParams` are still provided; the rest are not |

## Gaps and replacements

1. **Navigation `state`** (Next has none). Used 3x with data:
   - `AdminDPTAdd.tsx:110`, `AdminDPTEdit.tsx:123`: `navigate('/admin/dpt', {state:{refresh:true}})`, read and cleared at `AdminDPTList.tsx:59-62` (`navigate(pathname,{replace:true,state:{}})`).
   - `VoterQRScanner.tsx:108`: `navigate('/voting-tps/success', {state:{candidate,timestamp}})`. Check how `TPSSuccess`/the success page consumes it; the grep found no `location.state` read there, so this is probably dead data.
   - Replacement implemented: one entry in `sessionStorage['pemira.navState']` = `{target, state}`, set by `navigate`/`Link`/`Navigate`/`setSearchParams` and read by `useLocation().state` only while the URL matches `target` (pathname, or pathname+search). `state: {}` or a later navigation without state clears or overwrites it, as in react-router. Differences: state is per tab session and one entry deep (no per-history-entry state, so Back to an older entry does not restore its state); it survives reload until replaced, like history.state; `state` must be JSON-serialisable; on the server and first hydration `state` is `null` (`useSyncExternalStore` server snapshot), so effects that read it must run after mount (the `AdminDPTList` effect already does). Prefer query params (`?refresh=1`) in step 8 for the DPT refresh flow if the refresh must be deep-linkable.
2. **`useLocation()` is built from `usePathname` + `useSearchParams`**. `hash` is always `''` and `key` is `pathname+search` (0 uses). Using it requires a Suspense boundary (see 6).
3. **`NavLink` active class**: not used. Active state is hand-rolled from `location.pathname` (`AdminLayout.tsx:28-29`, `DashboardFooter.tsx:11-12`); works unchanged because `useLocation().pathname` is `usePathname()`.
4. **`navigate(-1)` / fallback**: 0 uses. `navigate(-1)` calls `router.back()`, `1` calls `forward()`, other deltas use `history.go`. Next has no history-length awareness, so a deep link plus Back leaves the app; callers needing a fallback should pass an explicit path (as `DetailKandidat.tsx:176,190` already does via `backPath`).
5. **`Outlet` / nested routes / `Routes` matching / 404 element**: replaced by file routes, route-group layouts and `not-found.tsx` (step 8). The `routes.ts` data table (`router/routes.ts:68-127`) is not interpreted at runtime.
6. **`useSearchParams` needs `<Suspense>`**: on prerendered pages `next build` fails ("Missing Suspense boundary with useSearchParams") unless the calling component is wrapped. Affects `TPSQRScanner`, `TPSPanelDashboard`, `AdminTPSPanel` and anything using `useLocation()`/`useSearchParams` from compat (including `AdminLayout`, `DashboardFooter`, `DetailKandidat`, `AdminDPTList`). Authenticated groups are planned client-only, so wrapping them in a single `<Suspense>` in each route-group layout is enough; public pages need their own boundary or `dynamic = 'force-dynamic'`.
7. **`useParams` typing/decoding**: returns `Partial<T>`; values are whatever `next/navigation` provides (not re-decoded). Old code reads `id` as `string | undefined` already. Async `params` applies only to server pages, not this hook.
8. **`Link` differences**: renders `next/link` (prefetch on by default in production; pass `prefetch={false}` to match react-router). `to` accepts string or `{pathname,search,hash}`; `relative`, `reloadDocument`, `viewTransition`, function `className`/`style` (NavLink only) are not supported. `state` is stored on click only.
9. **`Navigate` is effect-based** (no render-phase redirect), so it renders `null` first and guards flash nothing but cost one commit; the old `<Navigate>` did the same via effect.
10. **Programmatic `window.location.href = ...`** (e.g. `CandidatesPreview.tsx:45`, `PageHeader.tsx:40`, `TPSPanelHeader.tsx:44`, `AdminMonitoringLiveCount.tsx:166`) is plain browser code and keeps full reload semantics; no change required.
11. **Navigation is not awaited**: `navigate()` returns `void` as in react-router 7 without `flushSync`; `router.push` runs in a transition, so code that reads `window.location` immediately after is stale in both.
