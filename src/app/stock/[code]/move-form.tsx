"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

export interface BinItem {
  id: string;
  bin_code: string;
  qty_on_hand: number;
  reorder_point: number | null;
  location: string | null;
  product: { name: string; sku: string | null; category: string | null; image_url: string | null } | null;
}
export interface JobChoice {
  id: string;
  number: string | null;
  label: string;
}

type Direction = "take" | "add";
type Done = { message: string; qty_on_hand: number };

/**
 * Sue's flow (5 Dec 2026): scan → add or subtract → how many → which job it's
 * for / came back from → Send. Big targets, one screen, thumb-reachable.
 */
export function MoveForm({ item, jobs, todayJobs, staffName, needsPairing }: { item: BinItem; jobs: JobChoice[]; todayJobs: JobChoice[]; staffName: string; needsPairing: boolean }) {
  const router = useRouter();
  const [direction, setDirection] = useState<Direction | null>(null);
  const [qty, setQty] = useState(1);
  const [job, setJob] = useState<JobChoice | null>(null);
  const [noJob, setNoJob] = useState(false);
  const [search, setSearch] = useState("");
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [quoted, setQuoted] = useState<{ quantity: number } | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [onHand, setOnHand] = useState(item.qty_on_hand);

  useEffect(() => {
    if (needsPairing) fetch("/api/stock/pair", { method: "POST" }).catch(() => {});
  }, [needsPairing]);

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return [];
    return jobs.filter((j) => j.label.toLowerCase().includes(q)).slice(0, 8);
  }, [jobs, search]);

  const jobChosen = job !== null || noJob;
  const needsNote = direction === "take" && noJob && note.trim() === "";
  const over = direction === "take" && qty > onHand;
  const canSend = direction !== null && qty > 0 && jobChosen && !needsNote && !over && !sending;

  async function send(mode?: "extra" | "fulfil") {
    if (!direction) return;
    setSending(true);
    setError(null);
    try {
      const res = await fetch("/api/stock/move", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: item.bin_code, direction, quantity: qty, job_id: noJob ? null : job?.id ?? null, note: note.trim() || null, ...(mode ? { mode } : {}) }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.status === 409 && json.error === "already_quoted") {
        setQuoted({ quantity: Number(json.existing?.quantity ?? 0) });
        return;
      }
      if (!res.ok) throw new Error(json.error ?? "Didn't go through");
      if (navigator.vibrate) navigator.vibrate([30, 40, 30]);
      setOnHand(Number(json.qty_on_hand));
      setDone({ message: json.message, qty_on_hand: Number(json.qty_on_hand) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Didn't go through");
    } finally {
      setSending(false);
    }
  }

  function reset() {
    setDirection(null);
    setQty(1);
    setJob(null);
    setNoJob(false);
    setSearch("");
    setNote("");
    setQuoted(null);
    setError(null);
    setDone(null);
  }

  const low = item.reorder_point != null && onHand <= item.reorder_point;

  if (done) {
    return (
      <div className="flex flex-col px-5 pt-[max(env(safe-area-inset-top),24px)] pb-[max(env(safe-area-inset-bottom),20px)]" style={{ minHeight: "var(--app-height, 100dvh)" }}>
        <div className="flex flex-1 flex-col items-center justify-center text-center">
          <div className="flex h-20 w-20 items-center justify-center rounded-full bg-emerald-500/20">
            <svg viewBox="0 0 24 24" className="h-10 w-10 text-emerald-400" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m5 12 5 5L20 7" />
            </svg>
          </div>
          <p className="mt-5 text-lg font-semibold">Done</p>
          <p className="mt-2 max-w-xs text-sm text-white/70">{done.message}</p>
          <p className="mt-6 font-mono text-5xl font-semibold">{done.qty_on_hand}</p>
          <p className="text-xs uppercase tracking-wider text-white/50">in bin {item.bin_code}</p>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <button type="button" onClick={reset} className="rounded-xl border border-white/15 px-4 py-3.5 text-base font-medium">
            Same bin again
          </button>
          <button type="button" onClick={() => router.push("/stock")} className="rounded-xl bg-amber-400 px-4 py-3.5 text-base font-semibold text-[#0b1220]">
            Scan next
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col px-4 pt-[max(env(safe-area-inset-top),14px)] pb-[max(env(safe-area-inset-bottom),20px)]" style={{ minHeight: "var(--app-height, 100dvh)" }}>
      <header className="flex items-center justify-between pb-3">
        <Link href="/stock" className="-ml-1 flex items-center gap-1 text-sm text-white/60">
          <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
          Scan
        </Link>
        <p className="text-xs text-white/50">{staffName}</p>
      </header>

      {/* The bin */}
      <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/5 p-3">
        {item.product?.image_url ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={item.product.image_url} alt="" className="h-16 w-16 shrink-0 rounded-xl bg-white object-contain p-1" />
        ) : (
          <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-xl bg-white/10 font-mono text-xs text-white/60">{item.bin_code}</div>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold leading-tight">{item.product?.name ?? "Unknown product"}</p>
          <p className="mt-0.5 truncate text-xs text-white/50">
            <span className="font-mono text-amber-300">{item.bin_code}</span>
            {item.product?.sku ? ` · ${item.product.sku}` : ""}
            {item.location ? ` · ${item.location}` : ""}
          </p>
        </div>
        <div className="text-right">
          <p className={`font-mono text-2xl font-semibold leading-none ${onHand <= 0 ? "text-red-400" : low ? "text-amber-300" : ""}`}>{onHand}</p>
          <p className="text-[10px] uppercase tracking-wider text-white/50">in bin</p>
        </div>
      </div>

      {/* 1. Direction */}
      <div className="mt-4 grid grid-cols-2 gap-3">
        <Big active={direction === "take"} onClick={() => { setDirection("take"); setQuoted(null); }} tone="take">
          <span className="text-2xl">−</span>
          <span>Take out</span>
          <span className="text-[11px] font-normal opacity-70">for a job</span>
        </Big>
        <Big active={direction === "add"} onClick={() => { setDirection("add"); setQuoted(null); }} tone="add">
          <span className="text-2xl">+</span>
          <span>Put back</span>
          <span className="text-[11px] font-normal opacity-70">returned or received</span>
        </Big>
      </div>

      {direction && (
        <>
          {/* 2. Quantity */}
          <div className="mt-4 flex items-center justify-between rounded-2xl border border-white/10 bg-white/5 px-3 py-2">
            <button type="button" onClick={() => setQty((n) => Math.max(1, n - 1))} className="h-12 w-12 rounded-xl bg-white/10 text-2xl active:bg-white/20" aria-label="one less">−</button>
            <div className="text-center">
              <input
                type="number"
                inputMode="numeric"
                min={1}
                value={qty}
                onChange={(e) => { setQty(Math.max(1, Math.floor(Number(e.target.value) || 1))); setQuoted(null); }}
                className="w-24 bg-transparent text-center font-mono text-4xl font-semibold focus:outline-none"
              />
              <p className={`text-[11px] ${over ? "text-red-400" : "text-white/50"}`}>
                {over ? `only ${onHand} in the bin` : direction === "take" ? `${onHand} → ${onHand - qty}` : `${onHand} → ${onHand + qty}`}
              </p>
            </div>
            <button type="button" onClick={() => { setQty((n) => n + 1); setQuoted(null); }} className="h-12 w-12 rounded-xl bg-white/10 text-2xl active:bg-white/20" aria-label="one more">+</button>
          </div>

          {/* 3. Job */}
          <div className="mt-4">
            <p className="px-1 text-xs font-medium uppercase tracking-wider text-white/50">{direction === "take" ? "For which job?" : "Back from which job?"}</p>
            {job || noJob ? (
              <div className="mt-1.5 flex items-center justify-between rounded-xl border border-amber-400/50 bg-amber-400/10 px-3 py-3 text-sm">
                <span className="truncate">{noJob ? (direction === "take" ? "No job — general use" : "No job — stock received") : job?.label}</span>
                <button type="button" onClick={() => { setJob(null); setNoJob(false); setQuoted(null); }} className="ml-3 shrink-0 text-xs text-white/60">Change</button>
              </div>
            ) : (
              <>
                {todayJobs.length > 0 && (
                  <div className="mt-1.5 flex gap-2 overflow-x-auto pb-1">
                    {todayJobs.map((j) => (
                      <button key={j.id} type="button" onClick={() => setJob(j)} className="shrink-0 rounded-full border border-white/15 bg-white/5 px-3 py-2 text-xs active:bg-white/15">
                        <span className="font-mono">{j.number}</span> <span className="text-white/60">{j.label.split(" · ")[1] ?? ""}</span>
                      </button>
                    ))}
                  </div>
                )}
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Job number, site or customer…"
                  className="mt-1.5 block w-full rounded-xl border border-white/10 bg-white/5 px-4 py-3 text-base text-white placeholder:text-white/40 focus:border-amber-400 focus:outline-none"
                />
                {matches.length > 0 && (
                  <div className="mt-1.5 divide-y divide-white/10 overflow-hidden rounded-xl border border-white/10 bg-white/5">
                    {matches.map((j) => (
                      <button key={j.id} type="button" onClick={() => { setJob(j); setSearch(""); }} className="block w-full px-4 py-3 text-left text-sm active:bg-white/10">
                        {j.label}
                      </button>
                    ))}
                  </div>
                )}
                {search.trim() && matches.length === 0 && <p className="mt-1.5 px-1 text-xs text-white/50">No open job matches that.</p>}
                <button type="button" onClick={() => setNoJob(true)} className="mt-2 text-xs text-white/50 underline-offset-2 hover:underline">
                  {direction === "take" ? "Not for a job" : "Not from a job — new stock arrived"}
                </button>
              </>
            )}
          </div>

          {/* Note */}
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={direction === "take" && noJob ? "What's it for? (required)" : "Note (optional)"}
            className={`mt-3 block w-full rounded-xl border bg-white/5 px-4 py-3 text-base text-white placeholder:text-white/40 focus:border-amber-400 focus:outline-none ${needsNote ? "border-amber-400/60" : "border-white/10"}`}
          />

          {error && <p className="mt-3 rounded-xl bg-red-500/15 px-4 py-2.5 text-sm text-red-300">{error}</p>}

          {quoted ? (
            <div className="mt-3 space-y-2 rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-sm">
              <p className="font-medium">This job&rsquo;s quote already has {quoted.quantity} × this part on order.</p>
              <p className="text-xs text-white/70">Fulfil it from stock and it won&rsquo;t be billed again. Add as an extra and it goes on the next invoice.</p>
              <button type="button" disabled={sending} onClick={() => void send("fulfil")} className="w-full rounded-xl bg-amber-400 px-3 py-3 text-sm font-semibold text-[#0b1220] disabled:opacity-50">
                Fulfil the quoted {quoted.quantity} from stock
              </button>
              <button type="button" disabled={sending} onClick={() => void send("extra")} className="w-full rounded-xl border border-white/15 px-3 py-3 text-sm font-medium disabled:opacity-50">
                Add {qty} as an extra (billed)
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={!canSend}
              onClick={() => void send()}
              className={`mt-4 w-full rounded-xl px-5 py-4 text-lg font-semibold transition-colors disabled:opacity-40 ${direction === "take" ? "bg-red-400 text-[#0b1220]" : "bg-emerald-400 text-[#0b1220]"}`}
            >
              {sending ? "Sending…" : direction === "take" ? `Take ${qty} out` : `Put ${qty} back`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function Big({ active, onClick, tone, children }: { active: boolean; onClick: () => void; tone: Direction; children: React.ReactNode }) {
  const on = tone === "take" ? "border-red-400 bg-red-400/15 text-red-200" : "border-emerald-400 bg-emerald-400/15 text-emerald-200";
  return (
    <button type="button" onClick={onClick} className={`flex h-24 flex-col items-center justify-center gap-0.5 rounded-2xl border text-base font-semibold transition-colors ${active ? on : "border-white/10 bg-white/5 text-white/80 active:bg-white/10"}`}>
      {children}
    </button>
  );
}
