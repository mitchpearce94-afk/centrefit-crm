"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { decodeQrFromCanvas, binCodeFromScan } from "./qr";

interface LookupItem {
  bin_code: string;
  name: string;
  sku: string | null;
  qty_on_hand: number;
  location: string | null;
}

/** Viewfinder + a type-it-in fallback. Decoding is on-device (BarcodeDetector, else jsQR). */
export function StockHome({ staffName, needsPairing }: { staffName: string; needsPairing: boolean }) {
  const router = useRouter();
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [camState, setCamState] = useState<"starting" | "live" | "denied" | "none">("starting");
  const [q, setQ] = useState("");
  const [results, setResults] = useState<LookupItem[]>([]);
  const [searching, setSearching] = useState(false);
  const handled = useRef(false);

  // Session-authed open → pair the phone so next time it's instant.
  useEffect(() => {
    if (needsPairing) fetch("/api/stock/pair", { method: "POST" }).catch(() => {});
  }, [needsPairing]);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    let cancelled = false;
    async function start() {
      if (!navigator.mediaDevices?.getUserMedia) {
        setCamState("none");
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      } catch {
        setCamState("denied");
        return;
      }
      if (cancelled) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      await video.play().catch(() => {});
      setCamState("live");

      let last = 0;
      const tick = async (now: number) => {
        raf = requestAnimationFrame(tick);
        if (now - last < 150 || handled.current) return; // ~6 decodes/s is plenty
        last = now;
        const v = videoRef.current;
        const c = canvasRef.current;
        if (!v || !c || v.readyState < 2) return;
        const w = Math.min(640, v.videoWidth);
        const h = Math.round((v.videoHeight / v.videoWidth) * w) || 480;
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(v, 0, 0, w, h);
        const text = await decodeQrFromCanvas(c);
        if (!text) return;
        const code = binCodeFromScan(text);
        if (!code) return;
        handled.current = true;
        if (navigator.vibrate) navigator.vibrate(40);
        router.push(`/stock/${encodeURIComponent(code)}`);
      };
      raf = requestAnimationFrame(tick);
    }
    void start();
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [router]);

  useEffect(() => {
    const needle = q.trim();
    if (needle.length < 2) {
      setResults([]);
      return;
    }
    const t = setTimeout(async () => {
      setSearching(true);
      try {
        const res = await fetch(`/api/stock/lookup?q=${encodeURIComponent(needle)}`);
        const json = await res.json().catch(() => ({}));
        setResults(res.ok ? (json.items ?? []) : []);
      } finally {
        setSearching(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <div className="flex flex-col" style={{ minHeight: "var(--app-height, 100dvh)" }}>
      <header className="flex items-center justify-between px-5 pt-[max(env(safe-area-inset-top),14px)] pb-3">
        <div>
          <h1 className="text-lg font-semibold leading-tight">Stock</h1>
          <p className="text-xs text-white/50">{staffName}</p>
        </div>
        <Link href="/inventory" className="text-xs text-white/50 underline-offset-2 hover:underline">
          Inventory
        </Link>
      </header>

      <div className="relative mx-4 aspect-[4/5] overflow-hidden rounded-2xl bg-black/60">
        <video ref={videoRef} playsInline muted className="absolute inset-0 h-full w-full object-cover" />
        <canvas ref={canvasRef} className="hidden" />
        {camState === "live" && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="h-[62%] w-[72%] rounded-2xl border-2 border-amber-400/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
          </div>
        )}
        {camState === "starting" && <p className="absolute inset-0 flex items-center justify-center text-sm text-white/60">Starting camera…</p>}
        {camState === "denied" && (
          <p className="absolute inset-0 flex items-center justify-center px-8 text-center text-sm text-white/70">
            Camera blocked. Allow it in Settings, or type the bin code below.
          </p>
        )}
        {camState === "none" && (
          <p className="absolute inset-0 flex items-center justify-center px-8 text-center text-sm text-white/70">No camera here — type the bin code below.</p>
        )}
      </div>
      <p className="mt-3 text-center text-sm text-white/60">Point at the QR label on the bin</p>

      <div className="mt-5 px-4 pb-[max(env(safe-area-inset-bottom),16px)]">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="…or type the bin code, SKU or product"
          autoCapitalize="characters"
          className="block w-full rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-base text-white placeholder:text-white/40 focus:border-amber-400 focus:outline-none"
        />
        {(results.length > 0 || searching) && (
          <div className="mt-2 divide-y divide-white/10 overflow-hidden rounded-xl border border-white/10 bg-white/5">
            {results.map((r) => (
              <button
                key={r.bin_code}
                type="button"
                onClick={() => router.push(`/stock/${encodeURIComponent(r.bin_code)}`)}
                className="flex w-full items-center justify-between px-4 py-3 text-left active:bg-white/10"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{r.name}</p>
                  <p className="truncate text-xs text-white/50">
                    <span className="font-mono text-amber-300">{r.bin_code}</span>
                    {r.sku ? ` · ${r.sku}` : ""}
                    {r.location ? ` · ${r.location}` : ""}
                  </p>
                </div>
                <span className="ml-3 shrink-0 font-mono text-base">{r.qty_on_hand}</span>
              </button>
            ))}
            {searching && results.length === 0 && <p className="px-4 py-3 text-xs text-white/50">Searching…</p>}
          </div>
        )}
        {q.trim().length >= 2 && !searching && results.length === 0 && <p className="mt-2 px-1 text-xs text-white/50">Nothing in inventory matches that.</p>}
      </div>
    </div>
  );
}
