"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { brisbaneDateISO } from "@/lib/dates";
import { addDaysISO, fmtAUDate, proRataMonthly } from "@/lib/recurring/prorata";

/**
 * Put a mandate the customer has ALREADY signed (another club, another plan)
 * on this pending plan and activate it — the Centrefit version of Veyla's
 * one-mandate-per-account billing (docs/recurring-shared-mandate-CONTEXT.md).
 *
 * Step 1: pick the mandate (every mandate the CRM already charges, or paste
 *         an MD… id), see whose bank account it is, set the billing day and
 *         the service start, preview the pro-rata.
 * Step 2: result — the plan is live; offer to email the pro-rata invoice.
 *
 * Money moves on the dates shown. Nothing is emailed until the staffer hits
 * "Email invoice" on the result step.
 */

interface MandateOption {
  mandate_id: string;
  gc_customer_id: string;
  status: string;
  bank_name: string | null;
  account_last4: string | null;
  account_holder_name?: string | null;
  customer_name?: string | null;
  site_name?: string | null;
}

interface AttachResult {
  ok: true;
  planId: string;
  mandate: { id: string; accountHolder: string | null; bankName: string | null; last4: string | null };
  prorata: {
    invoiceId: string;
    invoiceNumber: string | null;
    total: number;
    from: string;
    to: string;
    days: number;
    chargeDate: string | null;
    gcPaymentId: string | null;
    status: "authorised" | "draft";
  } | null;
  warnings: string[];
  suggestedEmail: string | null;
}

function money(n: number): string {
  return n.toLocaleString("en-AU", { style: "currency", currency: "AUD" });
}

export function AttachMandateButton({
  planId,
  siteName,
  monthlyTotal,
  yearlyTotal,
  defaultEmail,
}: {
  planId: string;
  siteName: string;
  /** Sum of monthly items, inc GST. */
  monthlyTotal: number;
  /** Sum of yearly items, inc GST. */
  yearlyTotal: number;
  defaultEmail: string;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const today = brisbaneDateISO();

  const [open, setOpen] = useState(false);
  const [mandates, setMandates] = useState<MandateOption[] | null>(null);
  const [filter, setFilter] = useState("");
  const [mandateId, setMandateId] = useState("");
  const [verified, setVerified] = useState<MandateOption | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [pasteInput, setPasteInput] = useState("");
  const [firstInvoiceDate, setFirstInvoiceDate] = useState("");
  const [serviceStart, setServiceStart] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<AttachResult | null>(null);
  const [email, setEmail] = useState(defaultEmail);
  const [emailing, setEmailing] = useState(false);
  const [emailed, setEmailed] = useState(false);

  // Load every mandate the CRM already charges, once per open.
  useEffect(() => {
    if (!open || mandates !== null) return;
    fetch("/api/gc/mandates?scope=all")
      .then((r) => r.json().then((j) => ({ ok: r.ok, json: j })))
      .then(({ ok, json }) => {
        if (!ok) {
          toast(json.error ?? "Couldn't load mandates", "error");
          setMandates([]);
          return;
        }
        setMandates(json.mandates as MandateOption[]);
      })
      .catch((e) => {
        toast(e instanceof Error ? e.message : "Network error", "error");
        setMandates([]);
      });
  }, [open, mandates, toast]);

  // Verify the chosen mandate with GoCardless so the account holder is on screen.
  useEffect(() => {
    if (!mandateId) {
      setVerified(null);
      return;
    }
    let cancelled = false;
    setVerifying(true);
    fetch("/api/gc/mandates", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mandateId }),
    })
      .then((r) => r.json().then((j) => ({ ok: r.ok, json: j })))
      .then(({ ok, json }) => {
        if (cancelled) return;
        if (!ok) {
          toast(json.error ?? "Mandate lookup failed", "error");
          setVerified(null);
          setMandateId("");
          return;
        }
        setVerified(json.mandate as MandateOption);
      })
      .catch((e) => {
        if (!cancelled) toast(e instanceof Error ? e.message : "Network error", "error");
      })
      .finally(() => {
        if (!cancelled) setVerifying(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mandateId, toast]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = mandates ?? [];
    if (!q) return list;
    return list.filter((m) =>
      [m.customer_name, m.site_name, m.mandate_id].filter(Boolean).join(" ").toLowerCase().includes(q),
    );
  }, [mandates, filter]);

  const stubTo = firstInvoiceDate ? addDaysISO(firstInvoiceDate, -1) : "";
  const prorata = serviceStart && firstInvoiceDate && serviceStart < firstInvoiceDate
    ? proRataMonthly(monthlyTotal, serviceStart, stubTo)
    : null;
  const deadMandate = verified && ["cancelled", "failed", "expired", "blocked"].includes(verified.status);
  const canSubmit =
    !!mandateId && !!verified && !deadMandate && !verifying && !!firstInvoiceDate && firstInvoiceDate >= today &&
    (!serviceStart || serviceStart < firstInvoiceDate) && !submitting;

  function reset() {
    setOpen(false);
    setResult(null);
    setMandateId("");
    setVerified(null);
    setPasteInput("");
    setFilter("");
    setFirstInvoiceDate("");
    setServiceStart("");
    setEmailed(false);
    setEmail(defaultEmail);
  }

  async function submit() {
    if (!canSubmit) return;
    const lines = [
      `Attach mandate ${mandateId} to ${siteName}?`,
      verified?.account_holder_name ? `Debits ${verified.account_holder_name}${verified.account_last4 ? ` ••${verified.account_last4}` : ""}${verified.bank_name ? ` (${verified.bank_name})` : ""}.` : "",
      `Regular billing starts ${fmtAUDate(firstInvoiceDate)} — ${money(monthlyTotal)}/month${yearlyTotal > 0 ? ` + ${money(yearlyTotal)}/year` : ""}.`,
      prorata && prorata.amount > 0
        ? `Pro-rata ${money(prorata.amount)} for ${fmtAUDate(serviceStart)} – ${fmtAUDate(stubTo)} (${prorata.days} days) is invoiced now and debited on ${fmtAUDate(firstInvoiceDate)}.`
        : "No pro-rata invoice.",
      "The Xero repeating invoice goes live AUTHORISED and auto-sends like every other plan.",
    ].filter(Boolean);
    if (!confirm(lines.join("\n\n"))) return;

    setSubmitting(true);
    try {
      const res = await fetch(`/api/recurring-plans/${planId}/attach-mandate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mandateId,
          firstInvoiceDate,
          serviceStartDate: serviceStart || null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Attach failed");
      const r = json as AttachResult;
      setResult(r);
      if (r.suggestedEmail) setEmail(r.suggestedEmail);
      toast(`${siteName} is now billing on mandate ${r.mandate.id}`);
      router.refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Attach failed", "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function sendProRata() {
    if (!result?.prorata || !email.trim()) return;
    if (!confirm(`Email pro-rata invoice ${result.prorata.invoiceNumber ?? ""} (${money(result.prorata.total)}) to ${email.trim()} now?`)) return;
    setEmailing(true);
    try {
      const res = await fetch(`/api/invoices/${result.prorata.invoiceId}/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Send failed");
      setEmailed(true);
      toast(`Invoice emailed to ${email.trim()}`);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Send failed", "error");
    } finally {
      setEmailing(false);
    }
  }

  const inputCls =
    "mt-1 w-full rounded-md border border-border bg-input px-2.5 py-1.5 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 transition-colors"
        title="The customer already signed a mandate for another club or plan — bill this plan on it instead of chasing a new signup"
      >
        Attach existing mandate
      </button>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={(e) => { if (e.target === e.currentTarget && !submitting) reset(); }}>
          <div className="w-full max-w-lg rounded-lg border border-border bg-card p-5 shadow-2xl space-y-4 max-h-[92vh] overflow-y-auto">
            {!result ? (
              <>
                <div>
                  <h3 className="text-base font-semibold">Attach an existing mandate</h3>
                  <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                    Bill <span className="font-medium text-foreground">{siteName}</span> on a direct-debit authority the customer has already signed.
                    The plan keeps its own invoice and its own subscription; only the mandate is shared. No signup email is sent.
                  </p>
                </div>

                {/* Mandate */}
                <div className="space-y-2 rounded-md border border-border bg-muted/10 p-3">
                  <label className="block">
                    <span className="text-xs font-medium text-muted-foreground">Mandates the CRM already charges</span>
                    <input
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="Filter by customer or site…"
                      className={inputCls}
                    />
                  </label>
                  <select
                    value={mandateId}
                    onChange={(e) => setMandateId(e.target.value)}
                    size={Math.min(6, Math.max(3, filtered.length + 1))}
                    className="w-full rounded-md border border-border bg-input px-2 py-1 text-xs font-mono"
                  >
                    <option value="">{mandates === null ? "Loading…" : filtered.length === 0 ? "No matches" : "Pick…"}</option>
                    {filtered.map((m) => (
                      <option key={m.mandate_id} value={m.mandate_id}>
                        {m.customer_name ?? "—"}{m.site_name ? ` — ${m.site_name}` : ""} · {m.mandate_id}
                      </option>
                    ))}
                  </select>
                  <div className="flex gap-2">
                    <input
                      value={pasteInput}
                      onChange={(e) => setPasteInput(e.target.value)}
                      placeholder="…or paste an MD… id from GoCardless"
                      className="flex-1 rounded-md border border-border bg-input px-2.5 py-1.5 text-xs font-mono"
                    />
                    <button
                      type="button"
                      onClick={() => { const v = pasteInput.trim(); if (/^MD[A-Z0-9]+$/i.test(v)) setMandateId(v); else toast("That doesn't look like a mandate id (MD…)", "error"); }}
                      className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent"
                    >
                      Use
                    </button>
                  </div>
                  {mandateId && (
                    <div className={`rounded-md border p-2.5 text-xs ${deadMandate ? "border-red-500/40 bg-red-500/10 text-red-300" : "border-emerald-500/30 bg-emerald-500/5 text-emerald-200"}`}>
                      {verifying ? (
                        "Checking with GoCardless…"
                      ) : verified ? (
                        <>
                          <div className="font-mono">{verified.mandate_id} · {verified.status}</div>
                          <div className="mt-1">
                            Debits <span className="font-semibold">{verified.account_holder_name ?? "account holder unknown"}</span>
                            {verified.account_last4 ? ` ••${verified.account_last4}` : ""}{verified.bank_name ? ` — ${verified.bank_name}` : ""}
                          </div>
                          {!deadMandate && (
                            <div className="mt-1 text-[11px] text-emerald-300/80">
                              If that account belongs to a different entity than this site, make sure the customer has agreed in writing before you go on.
                            </div>
                          )}
                        </>
                      ) : (
                        "Couldn't verify this mandate."
                      )}
                    </div>
                  )}
                </div>

                {/* Dates */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block">
                    <span className="text-xs font-medium text-muted-foreground">Billing day — first regular invoice</span>
                    <input type="date" value={firstInvoiceDate} min={today} onChange={(e) => setFirstInvoiceDate(e.target.value)} className={inputCls} />
                    <span className="block mt-1 text-[11px] text-muted-foreground">Invoice + debit land on this date every month from here.</span>
                  </label>
                  <label className="block">
                    <span className="text-xs font-medium text-muted-foreground">Service started (optional)</span>
                    <input type="date" value={serviceStart} max={firstInvoiceDate ? addDaysISO(firstInvoiceDate, -1) : undefined} onChange={(e) => setServiceStart(e.target.value)} className={inputCls} />
                    <span className="block mt-1 text-[11px] text-muted-foreground">Earlier than the billing day → pro-rata invoice for the gap.</span>
                  </label>
                </div>

                {/* Preview */}
                <div className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-1.5">
                  <div className="flex justify-between">
                    <span className="text-muted-foreground">Monthly from {firstInvoiceDate ? fmtAUDate(firstInvoiceDate) : "…"}</span>
                    <span className="font-medium">{money(monthlyTotal)}</span>
                  </div>
                  {yearlyTotal > 0 && (
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Yearly services — in full on the first invoice</span>
                      <span className="font-medium">{money(yearlyTotal)}</span>
                    </div>
                  )}
                  {prorata && prorata.amount > 0 ? (
                    <div className="pt-1.5 border-t border-border/60">
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">
                          Pro-rata {fmtAUDate(serviceStart)} – {fmtAUDate(stubTo)} ({prorata.days} days), debited {fmtAUDate(firstInvoiceDate)}
                        </span>
                        <span className="font-semibold text-foreground">{money(prorata.amount)}</span>
                      </div>
                      <ul className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
                        {prorata.segments.map((s) => (
                          <li key={s.from} className="flex justify-between">
                            <span>{fmtAUDate(s.from)} – {fmtAUDate(s.to)} · {s.days}/{s.daysInMonth} days</span>
                            <span>{money(s.amount)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <div className="pt-1.5 border-t border-border/60 text-muted-foreground">No pro-rata invoice.</div>
                  )}
                </div>

                <div className="flex justify-end gap-2 pt-1">
                  <button onClick={reset} disabled={submitting} className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent transition-colors">
                    Cancel
                  </button>
                  <button
                    onClick={submit}
                    disabled={!canSubmit}
                    className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                  >
                    {submitting ? "Attaching…" : "Attach & activate"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <div>
                  <h3 className="text-base font-semibold">{siteName} is live</h3>
                  <p className="text-xs text-muted-foreground mt-1">
                    Mandate <span className="font-mono">{result.mandate.id}</span>
                    {result.mandate.accountHolder ? ` — ${result.mandate.accountHolder}${result.mandate.last4 ? ` ••${result.mandate.last4}` : ""}` : ""}.
                    Regular billing from {fmtAUDate(firstInvoiceDate)}.
                  </p>
                </div>

                {result.warnings.length > 0 && (
                  <ul className="rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-xs text-amber-300 space-y-1">
                    {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                )}

                {result.prorata ? (
                  <div className="rounded-md border border-border bg-muted/20 p-3 text-xs space-y-2">
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">
                        Pro-rata invoice {result.prorata.invoiceNumber ?? ""} · {fmtAUDate(result.prorata.from)} – {fmtAUDate(result.prorata.to)}
                        {result.prorata.status === "draft" ? " · DRAFT in Xero" : ""}
                      </span>
                      <span className="font-semibold">{money(result.prorata.total)}</span>
                    </div>
                    <div className="text-muted-foreground">
                      {result.prorata.gcPaymentId
                        ? `Debit scheduled ${result.prorata.chargeDate ? fmtAUDate(result.prorata.chargeDate) : ""} (${result.prorata.gcPaymentId}).`
                        : "No debit scheduled — see the warning above."}
                    </div>
                    <div className="flex gap-2 items-end pt-1">
                      <label className="flex-1 block">
                        <span className="text-[11px] text-muted-foreground">Email the invoice to</span>
                        <input value={email} onChange={(e) => setEmail(e.target.value)} className={inputCls} placeholder="accounts@…" />
                      </label>
                      <button
                        onClick={sendProRata}
                        disabled={emailing || emailed || !email.trim() || result.prorata.status !== "authorised"}
                        className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                      >
                        {emailed ? "Sent" : emailing ? "Sending…" : "Email invoice"}
                      </button>
                    </div>
                    <a href={`/invoices/${result.prorata.invoiceId}`} className="inline-block text-[11px] text-primary hover:underline">Open invoice</a>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">No pro-rata invoice was needed.</p>
                )}

                <div className="flex justify-end pt-1">
                  <button onClick={reset} className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90">
                    Done
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
