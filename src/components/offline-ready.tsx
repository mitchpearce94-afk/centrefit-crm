"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { DEVICE_CATALOG } from "@/lib/plan-builder/devices";

/**
 * Registers the service worker (public/sw.js) and warms its caches so the
 * plan builder opens with no network: the editor shell pages, every symbol
 * image, the PDF worker, the export sheet templates, and the JS/CSS chunks
 * this tab has already loaded (the worker can't see fetches that happened
 * before it took control). Runs once per build per session, and again when
 * the user lands in the plan builder so its lazy chunks get picked up too.
 */
const BUILD = process.env.NEXT_PUBLIC_BUILD_ID ?? "dev";
const WARM_KEY = `cf-offline-warm:${BUILD}`;

function staticAssets(): string[] {
  const symbols = DEVICE_CATALOG.map((d) => d.symbolImage).filter((s): s is string => !!s);
  const templates = [1, 2, 3, 4, 5, 6].map((n) => `/plan-builder/templates/page-${n}.svg`);
  return [...new Set([...symbols, ...templates, "/plan-builder/pdf.worker.min.mjs"])];
}

function loadedChunks(): string[] {
  const out = new Set<string>();
  for (const e of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
    try {
      const u = new URL(e.name);
      if (u.origin === location.origin && u.pathname.startsWith("/_next/static/")) out.add(u.pathname + u.search);
    } catch { /* ignore */ }
  }
  return [...out];
}

async function warmPages(paths: string[]) {
  if (!("caches" in window)) return;
  const cache = await caches.open("cf-pages-v1");
  await Promise.all(paths.map(async (p) => {
    try {
      const res = await fetch(p, { credentials: "same-origin", cache: "no-store", headers: { "x-cf-warm": "1" } });
      if (res.ok && !res.redirected && res.status === 200) await cache.put(new Request(location.origin + p), res);
    } catch { /* offline — nothing to warm */ }
  }));
}

function post(reg: ServiceWorkerRegistration, msg: unknown) {
  (reg.active ?? navigator.serviceWorker.controller)?.postMessage(msg);
}

export function OfflineReady() {
  const pathname = usePathname();

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    let cancelled = false;
    (async () => {
      try {
        const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
        await navigator.serviceWorker.ready;
        if (cancelled || !navigator.onLine) return;
        const inPlans = pathname.startsWith("/plans");
        const done = sessionStorage.getItem(WARM_KEY);
        // Once per build per tab for the heavy set; the editor's own chunks
        // whenever we're in it (cheap — the worker skips what it already has).
        if (!done) {
          window.setTimeout(() => {
            if (cancelled) return;
            post(reg, { type: "WARM", cache: "assets", urls: staticAssets() });
            post(reg, { type: "WARM", cache: "static", urls: loadedChunks() });
            void warmPages(["/plans", "/plans/new"]);
            sessionStorage.setItem(WARM_KEY, "1");
          }, 4000);
        }
        if (inPlans) {
          window.setTimeout(() => { if (!cancelled) post(reg, { type: "WARM", cache: "static", urls: loadedChunks() }); }, 6000);
        }
      } catch (err) {
        console.warn("[offline] service worker registration failed:", err);
      }
    })();
    return () => { cancelled = true; };
  }, [pathname]);

  return null;
}
