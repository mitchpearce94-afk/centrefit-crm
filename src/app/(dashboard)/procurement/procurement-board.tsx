"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { useToast } from "@/components/ui/toast";
import type { ProcurementGateSetting } from "@/lib/procurement/payment-gate";

export interface ReadyEntry {
  jobId: string;
  number: string | number | null;
  customerName: string;
  siteName: string | null;
  quoteRef: string;
  acceptedAt: string | null;
}

export interface ActiveEntry {
  jobId: string;
  number: string | number | null;
  customerName: string;
  siteName: string | null;
  total: number;
  inStock: number;
  order: number;
  ordered: number;
  received: number;
  poCount: number;
  /** Earliest ordered_at on the job (ISO) — null until something is ordered */
  orderedAt: string | null;
}

type Tab = "needs" | "ready" | "awaiting" | "complete";

// Job numbers are stored already including the "CFA" prefix (e.g. "CFA05030"),
// so only prepend "CFA-" when it isn't there (defensive for legacy numerics).
function jobLabel(n: string | number | null): string {
  if (n == null) return "?";
  const s = String(n);
  return /^cfa/i.test(s) ? s : `CFA-${s}`;
}

export function ProcurementBoard({
  gate,
  canToggleGate = false,
  ready,
  needsWork,
  awaitingDelivery,
  complete,
  dismissed = [],
}: {
  /** Company-wide payment gate (billing_settings.procurement_payment_gate). */
  gate: ProcurementGateSetting;
  /** Only Mitchell — the gate is a money guard. */
  canToggleGate?: boolean;
  ready: ReadyEntry[];
  needsWork: ActiveEntry[];
  awaitingDelivery: ActiveEntry[];
  complete: ActiveEntry[];
  dismissed?: ReadyEntry[];
}) {
  // Default to the tab that actually has work in it.
  const [tab, setTab] = useState<Tab>(
    needsWork.length > 0
      ? "needs"
      : ready.length > 0
        ? "ready"
        : awaitingDelivery.length > 0
          ? "awaiting"
          : "needs",
  );
  const router = useRouter();
  const supabase = createClient();
  const { toast } = useToast();
  const [busyJob, setBusyJob] = useState<string | null>(null);
  // Completed tab grows forever, so it gets a search box (job number, site, customer).
  const [completeSearch, setCompleteSearch] = useState("");
  const completeQuery = completeSearch.trim().toLowerCase();
  const completeFiltered = completeQuery
    ? complete.filter((e) =>
        [jobLabel(e.number), e.siteName ?? "", e.customerName]
          .join(" ")
          .toLowerCase()
          .includes(completeQuery),
      )
    : complete;

  // Company-wide payment gate switch (Mitchell only, 2026-12-10).
  const [gateBusy, setGateBusy] = useState(false);
  const [gateNote, setGateNote] = useState("");
  async function setGate(enabled: boolean) {
    setGateBusy(true);
    try {
      const res = await fetch("/api/procurement/payment-gate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled, note: gateNote }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast(json.error ?? "Couldn't change the payment gate", "error");
        return;
      }
      toast(enabled ? "Payment gate ON — jobs wait for payment again" : "Payment gate OFF — order before payment");
      setGateNote("");
      router.refresh();
    } finally {
      setGateBusy(false);
    }
  }
  const gateChanged = gate.changedAt
    ? new Date(gate.changedAt).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Brisbane" })
    : null;

  // Mark a job "no procurement needed" (or restore it). Used for labour-only
  // jobs that have nothing to order and would otherwise sit in Ready forever.
  async function setNoProcurement(jobId: string, value: boolean) {
    setBusyJob(jobId);
    const { data, error } = await supabase
      .from("jobs")
      .update({ procurement_not_required: value })
      .eq("id", jobId)
      .select("id");
    setBusyJob(null);
    if (error || !data || data.length === 0) {
      toast(error?.message ?? "Couldn't update — try again", "error");
      return;
    }
    toast(value ? "Marked — no procurement needed" : "Restored to Ready");
    router.refresh();
  }

  return (
    <div className="mt-6">
      <div
        className={
          gate.enabled
            ? "mb-4 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
            : "mb-4 rounded-md border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-100"
        }
      >
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-medium">{gate.enabled ? "Payment gate on" : "Payment gate off"}</span>
          <span>
            {gate.enabled
              ? "— jobs enter procurement once the customer has paid (over $1,000 owing blocks; big progress jobs wait for PP1)."
              : "— stock can be ordered before the customer pays, on every job."}
            {gateChanged ? ` Changed ${gateChanged}${gate.changedBy ? ` by ${gate.changedBy}` : ""}${gate.note ? ` — ${gate.note}` : ""}.` : ""}
          </span>
        </div>
        {canToggleGate && (
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <input
              value={gateNote}
              onChange={(e) => setGateNote(e.target.value)}
              placeholder={gate.enabled ? "Why open it? (optional)" : "Why close it? (optional)"}
              className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground"
            />
            <button
              onClick={() => setGate(!gate.enabled)}
              disabled={gateBusy}
              className="rounded-md border border-border bg-background px-3 py-1.5 text-xs text-foreground hover:bg-accent disabled:opacity-50"
            >
              {gateBusy ? "Saving…" : gate.enabled ? "Turn gate off — order before payment" : "Turn gate on — wait for payment"}
            </button>
          </div>
        )}
      </div>
      <div className="flex items-center gap-1 border-b border-border">
        <TabButton active={tab === "ready"} onClick={() => setTab("ready")}>
          Ready to start ({ready.length})
        </TabButton>
        <TabButton active={tab === "needs"} onClick={() => setTab("needs")}>
          Needs work ({needsWork.length})
        </TabButton>
        <TabButton active={tab === "awaiting"} onClick={() => setTab("awaiting")}>
          Awaiting delivery ({awaitingDelivery.length})
        </TabButton>
        <TabButton active={tab === "complete"} onClick={() => setTab("complete")}>
          Complete ({complete.length})
        </TabButton>
      </div>

      <div className="mt-4">
        {tab === "needs" && (
          <ActiveTable
            entries={needsWork}
            empty="Nothing needs work — every started job is fully received or in stock. 🎉"
            onRemove={(id) => setNoProcurement(id, true)}
            busyJob={busyJob}
          />
        )}
        {tab === "ready" && (
          <div className="space-y-4">
            {ready.length === 0 ? (
              <Empty
                text={
                  gate.enabled
                    ? "No jobs waiting to start. Full/service quotes and progress jobs under $1000 appear on acceptance; larger progress (PP1/PP2) jobs appear once PP1 is paid."
                    : "No jobs waiting to start. Every accepted quote appears here on acceptance — the payment gate is off."
                }
              />
            ) : (
              <div className="rounded-lg border border-border bg-card overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-left bg-muted/30 text-muted-foreground">
                      <th className="px-3 py-2 font-medium">Job</th>
                      <th className="px-3 py-2 font-medium">Quote</th>
                      <th className="px-3 py-2 font-medium">Customer</th>
                      <th className="px-3 py-2 font-medium">Site</th>
                      <th className="px-3 py-2 font-medium text-right w-32">Accepted</th>
                      <th className="px-3 py-2 font-medium text-right w-44"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {ready.map((e) => (
                      <tr key={e.jobId} className="border-b border-border last:border-0 hover:bg-accent/30">
                        <td className="px-3 py-2 font-mono">
                          <Link href={`/procurement/${e.jobId}`} className="text-primary hover:underline">
                            {jobLabel(e.number)}
                          </Link>
                        </td>
                        <td className="px-3 py-2 font-mono text-muted-foreground">{e.quoteRef}</td>
                        <td className="px-3 py-2">{e.customerName}</td>
                        <td className="px-3 py-2 text-muted-foreground">{e.siteName ?? "—"}</td>
                        <td className="px-3 py-2 text-right text-muted-foreground">
                          {e.acceptedAt ? new Date(e.acceptedAt).toLocaleDateString() : "—"}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => setNoProcurement(e.jobId, true)}
                            disabled={busyJob === e.jobId}
                            title="Remove this job from procurement (restorable below)"
                            className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:border-red-500/50 hover:text-red-400 transition-colors disabled:opacity-50"
                          >
                            {busyJob === e.jobId ? "…" : "Remove from procurement"}
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {dismissed.length > 0 && (
              <details className="rounded-lg border border-border bg-card">
                <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground hover:text-foreground">
                  Removed from procurement ({dismissed.length})
                </summary>
                <div className="overflow-x-auto border-t border-border">
                  <table className="w-full text-xs">
                    <tbody>
                      {dismissed.map((e) => (
                        <tr key={e.jobId} className="border-b border-border last:border-0 hover:bg-accent/30">
                          <td className="px-3 py-2 font-mono">
                            <Link href={`/procurement/${e.jobId}`} className="text-primary hover:underline">
                              {jobLabel(e.number)}
                            </Link>
                          </td>
                          <td className="px-3 py-2">{e.customerName}</td>
                          <td className="px-3 py-2 text-muted-foreground">{e.siteName ?? "—"}</td>
                          <td className="px-3 py-2 text-right w-28">
                            <button
                              type="button"
                              onClick={() => setNoProcurement(e.jobId, false)}
                              disabled={busyJob === e.jobId}
                              className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:border-foreground hover:text-foreground transition-colors disabled:opacity-50"
                            >
                              {busyJob === e.jobId ? "…" : "Restore"}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </div>
        )}
        {tab === "awaiting" && (
          <ActiveTable
            entries={awaitingDelivery}
            empty="Nothing on order — jobs land here once everything is ordered and we're just waiting on stock to arrive."
            onRemove={(id) => setNoProcurement(id, true)}
            busyJob={busyJob}
          />
        )}
        {tab === "complete" && (
          <div className="space-y-3">
            <input
              type="search"
              placeholder="Search completed by job number, site or customer…"
              value={completeSearch}
              onChange={(e) => setCompleteSearch(e.target.value)}
              className="w-full max-w-md rounded-md border border-border bg-background px-3 py-1.5 text-xs placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
            />
            <ActiveTable
              entries={completeFiltered}
              empty={
                completeQuery
                  ? `No completed jobs match "${completeSearch.trim()}".`
                  : "No completed procurement yet — finished jobs land here once every line is received or in stock."
              }
              onRemove={(id) => setNoProcurement(id, true)}
              busyJob={busyJob}
            />
          </div>
        )}
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`-mb-px border-b-2 px-3 py-1.5 text-xs font-medium transition-colors ${
        active
          ? "border-primary text-foreground"
          : "border-transparent text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="py-6 text-center text-xs text-muted-foreground">{text}</p>;
}

function ActiveTable({
  entries,
  empty,
  onRemove,
  busyJob,
}: {
  entries: ActiveEntry[];
  empty: string;
  onRemove?: (jobId: string) => void;
  busyJob?: string | null;
}) {
  if (entries.length === 0) return <Empty text={empty} />;
  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-border text-left bg-muted/30 text-muted-foreground">
            <th className="px-3 py-2 font-medium">Job</th>
            <th className="px-3 py-2 font-medium">Site</th>
            <th className="px-3 py-2 font-medium text-right w-16">Lines</th>
            <th className="px-3 py-2 font-medium text-right w-20">In Stock</th>
            <th className="px-3 py-2 font-medium text-right w-20">To Order</th>
            <th className="px-3 py-2 font-medium text-right w-20">Ordered</th>
            <th className="px-3 py-2 font-medium text-right w-20">Received</th>
            <th className="px-3 py-2 font-medium text-right w-20">POs</th>
            <th className="px-3 py-2 font-medium text-right w-24">Ordered</th>
            {onRemove && <th className="px-3 py-2 font-medium text-right w-24"></th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.jobId} className="border-b border-border last:border-0 hover:bg-accent/30">
              <td className="px-3 py-2 font-mono">
                <Link href={`/procurement/${e.jobId}`} className="text-primary hover:underline">
                  {jobLabel(e.number)}
                </Link>
              </td>
              <td className="px-3 py-2">
                <div className="font-medium">{e.siteName ?? e.customerName}</div>
                {e.siteName && e.customerName && e.customerName !== e.siteName && (
                  <div className="text-[10px] text-muted-foreground">{e.customerName}</div>
                )}
              </td>
              <td className="px-3 py-2 text-right font-mono">{e.total}</td>
              <td className="px-3 py-2 text-right font-mono text-sky-400">{e.inStock || "—"}</td>
              <td className="px-3 py-2 text-right font-mono text-amber-400">{e.order || "—"}</td>
              <td className="px-3 py-2 text-right font-mono text-indigo-400">{e.ordered || "—"}</td>
              <td className="px-3 py-2 text-right font-mono text-emerald-400">{e.received || "—"}</td>
              <td className="px-3 py-2 text-right font-mono text-muted-foreground">{e.poCount || "—"}</td>
              <td className="px-3 py-2 text-right text-muted-foreground" title="Earliest order date on this job">
                {e.orderedAt ? new Date(e.orderedAt).toLocaleDateString("en-AU", { day: "numeric", month: "short" }) : "—"}
              </td>
              {onRemove && (
                <td className="px-3 py-2 text-right">
                  <button
                    type="button"
                    onClick={() => onRemove(e.jobId)}
                    disabled={busyJob === e.jobId}
                    title="Remove this job from procurement (restorable from Ready → removed list)"
                    className="rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground hover:border-red-500/50 hover:text-red-400 transition-colors disabled:opacity-50"
                  >
                    {busyJob === e.jobId ? "…" : "Remove"}
                  </button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
