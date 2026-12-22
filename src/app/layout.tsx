import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
// Global CSS from the Vite entry (pemira/src/main.tsx imported it before rendering <App />).
import "../index.css";
// Import order mirrors pemira/src/App.tsx so the global cascade matches the Vite bundle: the provider modules
// (Toast.css, then Popup.css) are imported before "./App.css" there. Keep Providers above App.css.
import Providers from "./providers";
import "../App.css";

const title = "PEMIRA - Pemilihan Raya Universitas Wahidiyah";
const description =
  "Sistem Pemilihan Umum Elektronik untuk Pemilihan Raya (PEMIRA) Universitas Wahidiyah. Platform digital yang aman, transparan, dan efisien untuk demokrasi kampus.";

// Ported from pemira/index.html.
export const metadata: Metadata = {
  metadataBase: new URL("https://pemira.online"),
  title,
  description,
  keywords: ["pemira", "pemilu", "universitas wahidiyah", "unwaha", "voting", "pemilihan online", "e-voting"],
  authors: [{ name: "Universitas Wahidiyah" }],
  referrer: "strict-origin-when-cross-origin",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/favicon.ico", type: "image/x-icon" },
      { url: "/favicon-16x16.png", type: "image/png", sizes: "16x16" },
      { url: "/favicon-32x32.png", type: "image/png", sizes: "32x32" },
      { url: "/favicon-48x48.png", type: "image/png", sizes: "48x48" },
      { url: "/favicon-192x192.png", type: "image/png", sizes: "192x192" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  openGraph: {
    type: "website",
    url: "https://pemira.online/",
    title,
    description,
    images: ["/images/logo kpu.png"],
    locale: "id_ID",
  },
  twitter: {
    card: "summary_large_image",
    title,
    description,
    images: ["/images/logo kpu.png"],
  },
  other: {
    title,
    "twitter:url": "https://pemira.online/",
    "msapplication-TileColor": "#1e40af",
    "msapplication-TileImage": "/favicon-144x144.png",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: "#1e40af",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="id">
      <body>
        <div id="root">
          <Providers>{children}</Providers>
        </div>
      </body>
    </html>
  );
}
