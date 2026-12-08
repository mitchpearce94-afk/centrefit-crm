import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { ListSearch } from "@/components/ui/list-search";

const STATUS_COLOURS: Record<string, string> = {
  draft: "#6b7280",
  sent: "#3b82f6",
  accepted: "#22c55e",
  invoiced: "#06b6d4",
  declined: "#ef4444",
  expired: "#f59e0b",
};

const FOLLOWUP_AGE_DAYS = 7;

type Tab = "active" | "followup" | "accepted" | "invoiced" | "declined" | "expired";

export default async function QuotingPage({
  searchParams,
}: {
  searchParams: Promise<{ tab?: string; q?: string }>;
}) {
  const supabase = await createClient();
  const params = await searchParams;
  const tab = (params.tab ?? "active") as Tab;
  const q = (params.q ?? "").trim().toLowerCase();

  const [{ data: quotes, error }, { data: invoiceLinks }] = await Promise.all([
    supabase.from("quotes").select("*, customer:customers(id, name)").order("created_at", { ascending: false }),
    // Any non-void invoice with a quote_id flips that quote's display status
    // to "invoiced" — that's the signal Mitchell asked for ("once it's been
    // sent to invoice it needs to change status").
    supabase.from("invoices").select("quote_id").not("quote_id", "is", null).neq("status", "void"),
  ]);

  if (error) {
    return (
      <div className="text-destructive">
        Error loading quotes: {error.message}
      </div>
    );
  }

  const quoteIdsWithInvoices = new Set(
    (invoiceLinks ?? []).map((r: { quote_id: string | null }) => r.quote_id as string),
  );

  const now = new Date();
  const followupCutoffMs = now.getTime() - FOLLOWUP_AGE_DAYS * 86_400_000;
  const allQuotes = (quotes ?? []).map((q: any) => {
    const isExpired = q.status === "expired" || (q.expires_at && new Date(q.expires_at) < now && (q.status === "draft" || q.status === "sent"));
    const hasInvoice = quoteIdsWithInvoices.has(q.id);
    const sentAtMs = q.sent_at ? new Date(q.sent_at).getTime() : null;
    // A recorded follow-up (cron email or Cortex API) resets the 7-day clock.
    const lastTouchMs = Math.max(sentAtMs ?? 0, q.followup_sent_at ? new Date(q.followup_sent_at).getTime() : 0);
    const needsFollowup =
      q.status === "sent" &&
      sentAtMs !== null &&
      lastTouchMs <= followupCutoffMs;

    // Display status precedence:
    //   expired > invoiced (accepted + ≥1 non-void invoice) > raw status
    //   "lost" and "superseded" (Cortex API closes) sit in the Declined tab.
    const displayStatus = isExpired
      ? "expired"
      : q.status === "accepted" && hasInvoice
      ? "invoiced"
      : q.status === "lost" || q.status === "superseded"
      ? "declined"
      : q.status;

    return {
      ...q,
      displayStatus,
      _needsFollowup: needsFollowup,
      _sentAtMs: sentAtMs,
      _hasInvoice: hasInvoice,
    };
  });

  // Active = action-needed quotes only. Excludes accepted/invoiced (they
  // live in their own tabs), declined, and expired.
  const activeQuotes = allQuotes.filter((q) => q.displayStatus === "draft" || q.displayStatus === "sent");

  const activeCount = activeQuotes.length;
  const draftCount = allQuotes.filter((q) => q.displayStatus === "draft").length;
  const sentCount = allQuotes.filter((q) => q.displayStatus === "sent").length;
  const acceptedCount = allQuotes.filter((q) => q.displayStatus === "accepted").length;
  const invoicedCount = allQuotes.filter((q) => q.displayStatus === "invoiced").length;
  const declinedCount = allQuotes.filter((q) => q.displayStatus === "declined").length;
  const expiredCount = allQuotes.filter((q) => q.displayStatus === "expired").length;
  const followupCount = allQuotes.filter((q) => q._needsFollowup).length;

  // Search cuts across every tab — a ref or site name finds its quote no
  // matter which status bucket it's sitting in.
  const searchList = q
    ? allQuotes.filter((quote) =>
        [quote.ref, quote.site_name, quote.client_name, quote.customer?.name].some(
          (v) => v && String(v).toLowerCase().includes(q),
        ),
      )
    : null;

  const filtered =
    searchList ??
    (tab === "followup" ? allQuotes.filter((q) => q._needsFollowup)
    : tab === "accepted" ? allQuotes.filter((q) => q.displayStatus === "accepted")
    : tab === "invoiced" ? allQuotes.filter((q) => q.displayStatus === "invoiced")
    : tab === "declined" ? allQuotes.filter((q) => q.displayStatus === "declined")
    : tab === "expired" ? allQuotes.filter((q) => q.displayStatus === "expired")
    : activeQuotes);

  return (
    <div>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">Quoting</h1>
          <p className="mt-1 text-xs sm:text-sm text-muted-foreground">
            <span className="font-medium text-foreground tabular-nums">{allQuotes.length}</span> total quotes
          </p>
        </div>
        <div className="flex items-center gap-2">
        <Link
          href="/quoting/guided"
          className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-2 sm:px-4 text-sm font-semibold text-foreground transition-colors hover:bg-accent"
          title="No plan? Answer a few questions and the engine builds the quote."
        >
          Guided quote
        </Link>
        <Link
          href="/quoting/new"
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-2 sm:px-4 text-sm font-semibold text-primary-foreground shadow-sm transition-all hover:bg-primary/90 hover:shadow-md"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          New Quote
        </Link>
        </div>
      </div>

      {/* Stats bar — desktop/tablet only. On mobile the same numbers live as
          badges on the tab strip below, so duplicating them on a phone just
          eats vertical space. */}
      <div className="mt-4 hidden sm:grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="surface-card card-hover p-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Total</p>
          <p className="num-display num-gradient mt-2 text-2xl font-semibold">{allQuotes.length}</p>
        </div>
        <div className="surface-card card-hover p-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Active</p>
          <p className="num-display mt-2 text-2xl font-semibold" style={{ color: STATUS_COLOURS.sent }}>{activeCount}</p>
        </div>
        <div className="surface-card card-hover p-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Accepted</p>
          <p className="num-display mt-2 text-2xl font-semibold" style={{ color: STATUS_COLOURS.accepted }}>{acceptedCount}</p>
        </div>
        <div className="surface-card card-hover p-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Invoiced</p>
          <p className="num-display mt-2 text-2xl font-semibold" style={{ color: STATUS_COLOURS.invoiced }}>{invoicedCount}</p>
        </div>
        <div className="surface-card card-hover p-4">
          <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Expired</p>
          <p className="num-display mt-2 text-2xl font-semibold" style={{ color: STATUS_COLOURS.expired }}>{expiredCount}</p>
        </div>
      </div>

      {/* Tab strip — single-row horizontal scroll on mobile, no wrap */}
      <div className="mt-4 flex flex-nowrap items-center gap-1 border-b border-border overflow-x-auto scrollbar-hide -mx-4 px-4 sm:mx-0 sm:px-0">
        {[
          { key: "active", label: "Active", count: activeCount },
          { key: "followup", label: "Follow-up", count: followupCount, accent: followupCount > 0 },
          { key: "accepted", label: "Accepted", count: acceptedCount },
          { key: "invoiced", label: "Invoiced", count: invoicedCount },
          { key: "declined", label: "Declined", count: declinedCount },
          { key: "expired", label: "Expired", count: expiredCount },
        ].map((t) => {
          const active = tab === t.key;
          return (
            <Link
              key={t.key}
              href={(() => {
                const p = new URLSearchParams();
                if (t.key !== "active") p.set("tab", t.key);
                if (q) p.set("q", params.q!.trim());
                const qs = p.toString();
                return qs ? `/quoting?${qs}` : "/quoting";
              })()}
              className={`relative shrink-0 -mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
                active
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground"
              }`}
            >
              {t.label}
              {t.count > 0 && (
                <span
                  className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                    t.accent
                      ? "bg-amber-500/20 text-amber-300"
                      : active
                      ? "bg-primary/20 text-primary"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {t.count}
                </span>
              )}
            </Link>
          );
        })}
      </div>

      {/* Search — cuts across every tab while active */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <ListSearch placeholder="Search ref, site or client…" defaultValue={params.q ?? ""} />
        {q && (
          <p className="text-xs text-muted-foreground">
            {filtered.length} match{filtered.length === 1 ? "" : "es"} across all tabs
          </p>
        )}
      </div>

      {/* Quotes table */}
      <div className="mt-4 overflow-x-auto rounded-lg border border-border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/50">
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Ref</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Site</th>
              <th className="px-4 py-3 text-left font-medium text-muted-foreground">Status</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground hidden md:table-cell">Expires</th>
              <th className="px-4 py-3 text-right font-medium text-muted-foreground hidden md:table-cell">Created</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((quote: any) => {
              const colour = STATUS_COLOURS[quote.displayStatus] ?? "#6b7280";
              const expiresDate = quote.expires_at ? new Date(quote.expires_at) : null;
              const daysLeft = expiresDate ? Math.ceil((expiresDate.getTime() - now.getTime()) / 86400000) : null;
              return (
                <tr
                  key={quote.id}
                  className="border-b border-border last:border-0 transition-colors hover:bg-muted/30"
                >
                  <td className="px-4 py-3">
                    <Link
                      href={`/quoting/${quote.id}`}
                      className="font-mono font-medium text-foreground hover:text-primary transition-colors"
                    >
                      {quote.ref}
                    </Link>
                  </td>
                  <td className="px-4 py-3 font-medium text-foreground">
                    {quote.site_name ?? quote.customer?.name ?? quote.client_name ?? "\u2014"}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium capitalize"
                        style={{ backgroundColor: `${colour}20`, color: colour }}
                      >
                        <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: colour }} />
                        {quote.displayStatus}
                      </span>
                      {quote._needsFollowup && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300 uppercase tracking-wide">
                          Follow-up
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-3 text-right text-muted-foreground hidden md:table-cell">
                    {expiresDate ? (
                      <span className={daysLeft !== null && daysLeft <= 7 && daysLeft > 0 ? "text-amber-400" : daysLeft !== null && daysLeft <= 0 ? "text-red-400" : ""}>
                        {daysLeft !== null && daysLeft > 0 ? `${daysLeft}d left` : daysLeft === 0 ? "Today" : quote.displayStatus === "expired" ? "Expired" : "\u2014"}
                      </span>
                    ) : "\u2014"}
                  </td>
                  <td className="px-4 py-3 text-right text-muted-foreground hidden md:table-cell">
                    {new Date(quote.created_at).toLocaleDateString("en-AU")}
                  </td>
                </tr>
              );
            })}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-12 text-center text-muted-foreground">
                  {q
                    ? "No quotes match your search."
                    : tab === "followup"
                    ? "No quotes need a follow-up right now — sent quotes appear here once they pass 7 days without a customer response."
                    : tab === "active"
                    ? (allQuotes.length === 0
                      ? <>No quotes yet. <Link href="/quoting/new" className="text-primary hover:underline">Create your first quote</Link></>
                      : "Nothing needing action — drafts and sent-not-yet-responded quotes show here.")
                    : tab === "invoiced"
                    ? "No quotes have been invoiced yet. Quotes move here automatically once an invoice is created from them."
                    : `No ${tab} quotes.`}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
