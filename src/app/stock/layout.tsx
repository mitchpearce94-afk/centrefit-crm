import type { Metadata, Viewport } from "next";
import { ToastProvider } from "@/components/ui/toast";
import { ViewportHeightFix } from "@/components/viewport-height-fix";

// Stock app shell: no sidebar, no nav — scan a bin, move stock, done. Its own
// manifest + icon so it installs as a separate "Stock" home-screen app on the
// warehouse iPad and the techs' phones (docs/inventory-CONTEXT.md D10).
export const metadata: Metadata = {
  title: "Stock",
  manifest: "/stock/manifest.webmanifest",
  appleWebApp: { capable: true, title: "Stock", statusBarStyle: "black" },
  icons: { icon: "/stock-icon-192.png", apple: "/stock-apple-touch-icon.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  themeColor: "#0b1220",
};

export default function StockLayout({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider>
      <ViewportHeightFix />
      <div className="min-h-[var(--app-height,100dvh)] bg-[#0b1220] text-white">{children}</div>
    </ToastProvider>
  );
}
