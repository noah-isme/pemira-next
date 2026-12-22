import type { NextConfig } from "next";

/**
 * Pages that read QR codes with the camera; no other document may use it (docs/tps-flow.md 10). The policy belongs
 * to the document, so these pages are opened with a full page load (src/utils/cameraPage.ts).
 */
export const CAMERA_PAGES = ["/voting-tps/scanner", "/tps-panel/scan-qr", "/admin/tps/panel"];

const permissionsPolicy = (value: string) => [{ key: "Permissions-Policy", value }];

const nextConfig: NextConfig = {
  // Cache Components stays OFF: the app is fully dynamic (authenticated, live election data).
  cacheComponents: false,

  // The last matching rule wins for a header.
  headers: async () => [
    { source: "/:path*", headers: permissionsPolicy("camera=()") },
    ...CAMERA_PAGES.map((source) => ({ source, headers: permissionsPolicy("camera=(self)") })),
  ],

  // Two screens of the SPA's mocked station flow that have no counterpart (docs/tps-flow.md 6); the query is kept.
  redirects: async () => [
    { source: "/voting-tps/scan-candidate", destination: "/voting-tps/vote", permanent: false },
    { source: "/tps-panel/mode-voting", destination: "/tps-panel", permanent: false },
  ],
};

export default nextConfig;
