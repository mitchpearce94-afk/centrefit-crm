"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

const PASSKEY_DEVICE_KEY = "cf-passkey-device";

/**
 * Shown when a phone has neither a CRM session nor a paired Stock device —
 * once per phone. One passkey tap signs in, pairs the device (server-set
 * long-lived cookie) and reloads into whatever bin was being opened.
 * No passkey yet → the normal CRM login, which comes back here.
 */
export function StockPair({ next }: { next: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoPrompted = useRef(false);

  async function pair(silent = false) {
    if (!silent) {
      setBusy(true);
      setError(null);
    }
    const supabase = createClient();
    const { error } = await supabase.auth.signInWithPasskey();
    if (error) {
      if (!silent) {
        const msg = error.message.toLowerCase();
        setError(msg.includes("cancel") ? "Cancelled — tap to try again." : `Passkey sign-in failed: ${error.message}`);
        setBusy(false);
      }
      return;
    }
    try {
      localStorage.setItem(PASSKEY_DEVICE_KEY, "1");
    } catch {}
    try {
      await fetch("/api/stock/pair", { method: "POST" });
    } catch {}
    window.location.reload();
  }

  useEffect(() => {
    let hinted = false;
    try {
      hinted = localStorage.getItem(PASSKEY_DEVICE_KEY) === "1";
    } catch {}
    if (hinted && !autoPrompted.current) {
      autoPrompted.current = true;
      const t = setTimeout(() => void pair(true), 0);
      return () => clearTimeout(t);
    }
  }, []);

  return (
    <div className="flex flex-col items-center justify-center gap-6 px-8 text-center" style={{ height: "var(--app-height, 100dvh)" }}>
      <div>
        <BoxGlyph className="mx-auto h-12 w-12 text-amber-400" />
        <h1 className="mt-3 text-xl font-semibold">Stock</h1>
        <p className="mt-1 text-sm text-white/60">One tap to set this phone up — you won&rsquo;t be asked again.</p>
      </div>
      {error && <p className="max-w-xs rounded-lg bg-red-500/15 px-4 py-2 text-xs text-red-300">{error}</p>}
      <button
        type="button"
        onClick={() => void pair()}
        disabled={busy}
        className="w-full max-w-xs rounded-xl bg-amber-400 px-5 py-3.5 text-base font-semibold text-[#0b1220] disabled:opacity-60"
      >
        {busy ? "Signing in…" : "Sign in with Face ID"}
      </button>
      <a href={`/login?next=${encodeURIComponent(next)}`} className="text-xs text-white/50 underline-offset-2 hover:underline">
        No passkey yet? Sign in with your password
      </a>
    </div>
  );
}

function BoxGlyph({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 8.5 12 3 3 8.5v7L12 21l9-5.5v-7Z" />
      <path d="M3 8.5 12 14l9-5.5M12 14v7" />
    </svg>
  );
}
