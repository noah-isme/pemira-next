/**
 * Route manifest: 49 of the 52 URLs of the legacy SPA (pemira/src/router/routes.ts:68-121), one App Router page each.
 * Of the others, /voting-tps/scan-candidate and /tps-panel/mode-voting are redirects (next.config.ts), and /demo
 * (invented accounts) is removed (docs/parity/not-ported.md).
 * Not interpreted at runtime; the file routes under src/app/(group)/... are the source of truth and
 * src/router/__tests__/routeManifest.test.ts asserts that they match this table exactly.
 *
 * Groups (route-group layouts under src/app):
 *   public       no guard, server-prerendered
 *   public-only  PublicOnlyRoute: a voter session redirects to /dashboard (was `publicOnly`)
 *   voter        ProtectedRoute: STUDENT, LECTURER, STAFF; others go to /login (was `requiresAuth`), client-only
 *   admin        AdminProtectedRoute: ADMIN, SUPER_ADMIN; others go to /admin/login (was `requiresAdminAuth`), client-only
 *   tps-panel    TpsPanelGuard (fix (d)): TPS_OPERATOR, ADMIN, SUPER_ADMIN, client-only (so is /admin/tps/panel)
 * The voter, admin and tps-panel groups are also refused at the HTTP level by src/proxy.ts (src/config/access.ts).
 * Unknown URLs render the landing page via src/app/not-found.tsx (was the `*` fallback route).
 */
export type RouteGroup = 'public' | 'public-only' | 'voter' | 'admin' | 'tps-panel'

export type RouteDefinition = {
  id: string
  path: string
  /** Default export of src/views/<view>.tsx rendered by the page. */
  view: string
  group: RouteGroup
}

export const appRoutes: RouteDefinition[] = [
  { id: 'landing', path: '/', view: 'LandingPage', group: 'public' },
  { id: 'panduan', path: '/panduan', view: 'Panduan', group: 'public' },
  { id: 'login', path: '/login', view: 'LoginMahasiswa', group: 'public-only' },
  { id: 'reset-password', path: '/reset-password', view: 'ResetPassword', group: 'public-only' },
  { id: 'register', path: '/register', view: 'ActivationInfo', group: 'public-only' },
  { id: 'admin-login', path: '/admin/login', view: 'AdminLogin', group: 'public' },
  { id: 'dashboard', path: '/dashboard', view: 'DashboardPemilihHiFi', group: 'voter' },
  { id: 'voter-history', path: '/dashboard/riwayat', view: 'VoterHistory', group: 'voter' },
  { id: 'voter-candidates', path: '/dashboard/kandidat', view: 'VoterCandidates', group: 'voter' },
  { id: 'voter-candidate-detail', path: '/dashboard/kandidat/detail/:id', view: 'VoterCandidateDetail', group: 'voter' },
  { id: 'voter-help', path: '/dashboard/bantuan', view: 'VoterHelp', group: 'voter' },
  { id: 'voter-profile', path: '/dashboard/profil', view: 'VoterProfile', group: 'voter' },
  { id: 'candidates', path: '/kandidat', view: 'DaftarKandidat', group: 'public' },
  { id: 'candidate-detail', path: '/kandidat/detail/:id', view: 'DetailKandidat', group: 'public' },
  { id: 'online-voting', path: '/voting', view: 'VotingOnline', group: 'voter' },
  { id: 'tps-home', path: '/voting-tps', view: 'VotingTPS', group: 'voter' },
  { id: 'tps-scanner', path: '/voting-tps/scanner', view: 'TPSScanner', group: 'voter' },
  { id: 'tps-validate', path: '/voting-tps/validate', view: 'TPSValidation', group: 'voter' },
  { id: 'tps-vote', path: '/voting-tps/vote', view: 'TPSVoting', group: 'voter' },
  { id: 'tps-success', path: '/voting-tps/success', view: 'TPSSuccess', group: 'voter' },
  { id: 'hasil-pemilihan', path: '/hasil', view: 'ElectionResults', group: 'public' },
  { id: 'tps-panel', path: '/tps-panel', view: 'TPSPanelDashboard', group: 'tps-panel' },
  { id: 'tps-panel-history', path: '/tps-panel/riwayat', view: 'TPSPanelHistory', group: 'tps-panel' },
  { id: 'tps-panel-scan-qr', path: '/tps-panel/scan-qr', view: 'TPSQRScanner', group: 'tps-panel' },
  { id: 'tps-panel-checkin-success', path: '/tps-panel/checkin-success', view: 'TPSCheckInSuccess', group: 'tps-panel' },
  { id: 'tps-panel-voter-detail', path: '/tps-panel/detail/:id', view: 'TPSVoterDetail', group: 'tps-panel' },
  { id: 'tps-panel-settings', path: '/tps-panel/settings', view: 'TPSPanelSettings', group: 'tps-panel' },
  { id: 'admin-tps-panel', path: '/admin/tps/panel', view: 'AdminTPSPanel', group: 'admin' },
  { id: 'admin-dashboard', path: '/admin', view: 'AdminDashboard', group: 'admin' },
  { id: 'admin-candidates', path: '/admin/kandidat', view: 'AdminCandidatesList', group: 'admin' },
  { id: 'admin-candidate-add', path: '/admin/kandidat/tambah', view: 'AdminCandidateForm', group: 'admin' },
  { id: 'admin-candidate-edit', path: '/admin/kandidat/:id/edit', view: 'AdminCandidateForm', group: 'admin' },
  { id: 'admin-candidate-preview', path: '/admin/kandidat/:id/preview', view: 'AdminCandidatePreview', group: 'admin' },
  { id: 'admin-election-settings', path: '/admin/pengaturan', view: 'AdminElectionSettings', group: 'admin' },
  { id: 'admin-election-flow-guide', path: '/admin/pengaturan/panduan', view: 'AdminFlowGuide', group: 'admin' },
  { id: 'admin-monitoring', path: '/admin/monitoring', view: 'AdminMonitoringLiveCount', group: 'admin' },
  { id: 'admin-tps-list', path: '/admin/tps', view: 'AdminTPSList', group: 'admin' },
  { id: 'admin-tps-add', path: '/admin/tps/tambah', view: 'AdminTPSForm', group: 'admin' },
  { id: 'admin-tps-edit', path: '/admin/tps/:id/edit', view: 'AdminTPSForm', group: 'admin' },
  { id: 'admin-tps-detail', path: '/admin/tps/:id', view: 'AdminTPSDetail', group: 'admin' },
  { id: 'admin-dpt-list', path: '/admin/dpt', view: 'AdminDPTList', group: 'admin' },
  { id: 'admin-dpt-import', path: '/admin/dpt/import', view: 'AdminDPTImport', group: 'admin' },
  { id: 'admin-dpt-add', path: '/admin/dpt/tambah', view: 'AdminDPTAdd', group: 'admin' },
  { id: 'admin-dpt-edit', path: '/admin/dpt/:id/edit', view: 'AdminDPTEdit', group: 'admin' },
  { id: 'admin-dpt-detail', path: '/admin/dpt/:id', view: 'AdminDPTDetail', group: 'admin' },
  { id: 'admin-users', path: '/admin/users', view: 'AdminUserManagement', group: 'admin' },
  { id: 'jadwal-pemilu', path: '/jadwal', view: 'JadwalPemilu', group: 'public' },
  { id: 'tentang', path: '/tentang', view: 'Tentang', group: 'public' },
  { id: 'kontak-panitia', path: '/kontak', view: 'ContactPanitia', group: 'public' },
]

export const fallbackView = 'LandingPage'
