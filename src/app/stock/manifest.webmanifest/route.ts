/** Manifest for the Stock home-screen app — separate from the CRM's so "Add to Home Screen" from /stock installs its own icon. */
export function GET() {
  return Response.json(
    {
      id: "/stock",
      name: "Centrefit Stock",
      short_name: "Stock",
      description: "Scan a bin — take parts for a job or put them back.",
      start_url: "/stock",
      scope: "/stock",
      display: "standalone",
      orientation: "portrait",
      background_color: "#0b1220",
      theme_color: "#0b1220",
      icons: [
        { src: "/stock-icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/stock-icon-512.png", sizes: "512x512", type: "image/png" },
        { src: "/stock-icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    },
    { headers: { "Content-Type": "application/manifest+json", "Cache-Control": "public, max-age=3600" } },
  );
}
