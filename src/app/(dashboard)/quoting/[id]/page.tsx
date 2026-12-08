import { createClient } from "@/lib/supabase/server";
import { notFound } from "next/navigation";
import { withLiveSite } from "@/lib/quotes/live-site";
import Link from "next/link";
import { DEVICE_TYPES } from "@/lib/quote-engine";
import { planCountDiffs } from "@/lib/quote-engine/lint";
import { QuoteActions } from "./quote-actions";
import { QuoteInvoices } from "./quote-invoices";
import { QuoteBuilders } from "./quote-builders";
import { SupplierPricing } from "./supplier-pricing";
import { DocumentActivityTimeline } from "@/components/document-activity-timeline";

function fmt(n: number): string {
  return n.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const STATUS_COLOURS: Record<string, string> = {
  draft: "#6b7280",
  sent: "#3b82f6",
  accepted: "#22c55e",
  declined: "#ef4444",
  lost: "#ef4444",
  superseded: "#a855f7",
  expired: "#f59e0b",
};

export default async function QuoteDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const supabase = await createClient();

  const [quoteResult, lineItemsResult, extrasResult, jobsResult, invoicesResult, productsResult, scopeRolesResult, linkedPlanResult, deviceTypesResult] = await Promise.all([
    supabase.from("quotes").select("*, customer:customers(id, name, customer_contacts(*)), template:quote_rule_templates(id, name, slug)").eq("id", id).single(),
    supabase
      .from("quote_line_items")
      .select("*, quote_products(supplier_id, cost_updated_at, suppliers(id, name, email))")
      .eq("quote_id", id)
      .order("sort_order"),
    supabase.from("quote_extras").select("*").eq("quote_id", id).order("sort_order"),
    supabase.from("jobs").select("id, number, customer:customers(name)").order("number", { ascending: false }).limit(200),
    supabase.from("invoices").select("*").eq("quote_id", id).order("created_at", { ascending: true }),
    supabase.from("quote_products").select("id, scope_role, name, sku"),
    supabase.from("quote_scope_roles").select("slug, description"),
    supabase.from("plan_files").select("id, name, revision, updated_at, device_counts").eq("quote_id", id).maybeSingle(),
    supabase.from("quote_device_types").select("code, legend"),
  ]);
  const roleDescriptions: Record<string, string> = {};
  for (const r of scopeRolesResult.data ?? []) {
    if (r.description && r.description.trim().length > 0) {
      roleDescriptions[r.slug] = r.description.trim();
    }
  }
  const jobs = (jobsResult.data ?? []).map((j: any) => ({
    id: j.id, number: j.number,
    customer_name: Array.isArray(j.customer) ? j.customer[0]?.name : j.customer?.name || null,
  }));

  if (quoteResult.error || !quoteResult.data) notFound();

  // Drafts follow the site record; sent quotes keep their frozen copy.
  const quote = (await withLiveSite(supabase, quoteResult.data as any)) as any;
  const lineItems = (lineItemsResult.data ?? []) as any[];
  const extras = (extrasResult.data ?? []) as any[];
  const invoices = (invoicesResult.data ?? []) as any[];
  const pricing = quote.pricing_snapshot;
  // Builders on the quote's site + who this quote was tendered to
  // (docs/job-lifecycle-CONTEXT.md D9–D11).
  const [{ data: siteBuildersData }, { data: tenderData }] = await Promise.all([
    quote.site_id
      ? supabase.from("site_builders").select("id, name, email").eq("site_id", quote.site_id).order("created_at")
      : Promise.resolve({ data: [] as { id: string; name: string; email: string | null }[] }),
    supabase.from("quote_builders").select("site_builder_id, status, sent_at, viewed_at, responded_at, response_token").eq("quote_id", id),
  ]);
  const siteBuilders = (siteBuildersData ?? []) as { id: string; name: string; email: string | null }[];
  const tender = ((tenderData ?? []) as any[]).map((t) => ({
    siteBuilderId: t.site_builder_id as string,
    status: t.status as "pending" | "sent" | "accepted" | "declined" | "lost",
    sentAt: t.sent_at as string | null,
    viewedAt: t.viewed_at as string | null,
    respondedAt: t.responded_at as string | null,
    responseToken: t.response_token as string | null,
  }));
  const tenderBuilders = tender
    .filter((t) => t.status === "pending" || t.status === "sent")
    .map((t) => siteBuilders.find((b) => b.id === t.siteBuilderId))
    .filter((b): b is { id: string; name: string; email: string | null } => !!b);
  const statusColour = STATUS_COLOURS[quote.status] ?? "#6b7280";
  const isProgress = quote.quote_type === "progress";

  // Group BOM by category
  const bomByCategory = new Map<string, any[]>();
  for (const item of lineItems) {
    const list = bomByCategory.get(item.category) ?? [];
    list.push(item);
    bomByCategory.set(item.category, list);
  }

  // Device count summary
  const deviceCounts = (quote.device_counts || {}) as Record<string, number>;
  const activeDevices = Object.entries(deviceCounts).filter(([, v]) => v > 0);

  // Plan drift — the linked plan's counts vs the copy on this quote. The
  // quote never follows the plan on its own (Diggers Rest, 4 Nov 2026: Veyla
  // Protect camera on the plan, nothing on the quote, sent and accepted).
  const linkedPlan = linkedPlanResult.data as { id: string; name: string; revision: string | null; updated_at: string | null; device_counts: Record<string, number> | null } | null;
  const planDrift = quote.quote_mode !== "manual" && linkedPlan ? planCountDiffs(linkedPlan.device_counts, deviceCounts, deviceTypesResult.data ?? []) : [];
  const driftOverridden = !!((quote.lint_overrides ?? {}) as Record<string, string>)[
    Object.keys((quote.lint_overrides ?? {}) as Record<string, string>).find((k) => k.startsWith("plan_count_drift|")) ?? ""
  ];

  return (
    <div>
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <div className="flex items-center gap-3">
            <Link href="/quoting" className="text-sm text-muted-foreground hover:text-foreground transition-colors">&larr; Quotes</Link>
            <h1 className="text-2xl font-bold tracking-tight font-mono">{quote.ref}</h1>
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium capitalize"
              style={{ backgroundColor: `${statusColour}20`, color: statusColour }}
            >
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: statusColour }} />
              {quote.status}
            </span>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {quote.customer?.name || quote.client_name}
            {quote.site_name && ` — ${quote.site_name}`}
            {quote.site_address && <span className="ml-2 text-xs">{quote.site_address}</span>}
          </p>
          {quote.closed_reason && (
            <p className="mt-1 text-xs text-muted-foreground">
              <span className="capitalize">{quote.status}</span>: {quote.closed_reason}
            </p>
          )}
        </div>
        <QuoteActions
          quoteId={quote.id}
          status={quote.status}
          quoteRef={quote.ref}
          clientName={quote.customer?.name || quote.client_name}
          siteName={quote.site_name}
          siteAddress={quote.site_address}
          quoteType={quote.quote_type || "full"}
          pricing={pricing}
          deviceCounts={deviceCounts}
          lineItems={lineItems}
          createdAt={quote.created_at}
          siteInfo={{
            site_sqm: quote.site_sqm ?? 0,
            door_count: quote.door_count ?? 0,
            external_camera_count: quote.external_camera_count ?? 0,
            concrete_mount_black: quote.concrete_mount_black ?? 0,
            concrete_mount_white: quote.concrete_mount_white ?? 0,
            cardio_count: quote.cardio_count ?? 0,
            tv_count: quote.tv_count ?? 0,
            ceiling_tv_count: quote.ceiling_tv_count ?? 0,
            wall_tv_mount_count: quote.wall_tv_mount_count ?? 0,
            ceiling_tv_mount_count: quote.ceiling_tv_mount_count ?? 0,
            separate_studio_zone: quote.separate_studio_zone ?? false,
          }}
          scopeOverrides={quote.scope_overrides ?? null}
          productScopeRoles={(productsResult.data ?? []) as any}
          roleDescriptions={roleDescriptions}
          quoteMode={(quote.quote_mode as "plan" | "manual") ?? "plan"}
          manualScopeText={quote.labour_data?.scope_of_works ?? ""}
          manualOngoingCosts={Array.isArray(quote.labour_data?.ongoing_costs) ? quote.labour_data.ongoing_costs : []}
          subcontract={quote.subcontract ?? null}
          contactEmail={quote.customer?.customer_contacts?.find((c: any) => c.is_primary)?.email ?? null}
          jobId={quote.job_id ?? null}
          jobs={jobs}
          tenderBuilders={tenderBuilders}
        />
      </div>

      {/* Payment tracking for progress quotes — derived from linked invoices */}
      {isProgress && quote.status === "accepted" && (() => {
        const pp1Inv = invoices.find((i) => i.invoice_type === "progress_pp1" && i.status !== "void");
        const pp2Inv = invoices.find((i) => i.invoice_type === "progress_pp2" && i.status !== "void");

        function derivedPaymentState(inv: typeof pp1Inv): { label: string; tone: "paid" | "due" | "draft" | "pending" } {
          if (!inv) return { label: "Pending", tone: "pending" };
          if (inv.status === "paid") return { label: "Paid", tone: "paid" };
          if (inv.status === "draft") return { label: "Draft", tone: "draft" };
          return { label: "Awaiting payment", tone: "due" };
        }

        const TONE_CLASSES: Record<"paid" | "due" | "draft" | "pending", { border: string; pill: string }> = {
          paid: { border: "border-emerald-500/30 bg-emerald-500/5", pill: "bg-emerald-500/10 text-emerald-400" },
          due: { border: "border-amber-500/30 bg-amber-500/5", pill: "bg-amber-500/10 text-amber-400" },
          draft: { border: "border-blue-500/30 bg-blue-500/5", pill: "bg-blue-500/10 text-blue-400" },
          pending: { border: "border-border", pill: "bg-muted text-muted-foreground" },
        };

        const pp1State = derivedPaymentState(pp1Inv);
        const pp2State = derivedPaymentState(pp2Inv);

        return (
          <div className="mt-5 grid grid-cols-2 gap-4">
            <div className={`rounded-lg border-2 p-4 ${TONE_CLASSES[pp1State.tone].border}`}>
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-medium text-muted-foreground uppercase">PP1 — On Acceptance</p>
                  <p className="text-xl font-bold font-mono mt-1">${pricing ? fmt(Math.round(pricing.pp1.total * 110) / 100) : "—"}</p>
                  {pp1Inv?.xero_invoice_number && (
                    <p className="text-[11px] text-muted-foreground font-mono mt-0.5">{pp1Inv.xero_invoice_number}</p>
                  )}
                </div>
                <span className={`rounded-full px-3 py-1 text-xs font-medium ${TONE_CLASSES[pp1State.tone].pill}`}>
                  {pp1State.label}
                </span>
              </div>
            </div>
            <div className={`rounded-lg border-2 p-4 ${TONE_CLASSES[pp2State.tone].border}`}>
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs font-medium text-muted-foreground uppercase">PP2 — On Completion</p>
                  <p className="text-xl font-bold font-mono mt-1">${pricing ? fmt(pricing.totalIncGST - Math.round(pricing.pp1.total * 110) / 100) : "—"}</p>
                  {pp2Inv?.xero_invoice_number && (
                    <p className="text-[11px] text-muted-foreground font-mono mt-0.5">{pp2Inv.xero_invoice_number}</p>
                  )}
                </div>
                <span className={`rounded-full px-3 py-1 text-xs font-medium ${TONE_CLASSES[pp2State.tone].pill}`}>
                  {pp2State.label}
                </span>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Pricing summary cards */}
      {pricing && (
        <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-lg border border-border bg-card p-4 text-center">
            <p className="text-[10px] font-medium text-muted-foreground uppercase">Total (ex GST)</p>
            <p className="text-lg font-bold font-mono mt-1">${fmt(pricing.totalExGST)}</p>
            {(() => { const o = priceOverride(pricing); return o ? (
              <p className="mt-1 text-[10px] text-amber-400">Negotiated · list ${fmt(o.listExGST)} ({o.saving >= 0 ? "−" : "+"}${fmt(Math.abs(o.saving))})</p>
            ) : null; })()}
          </div>
          <div className="rounded-lg border border-border bg-card p-4 text-center">
            <p className="text-[10px] font-medium text-muted-foreground uppercase">GST</p>
            <p className="text-lg font-bold font-mono mt-1">${fmt(pricing.gst)}</p>
          </div>
          <div className="rounded-lg border border-border bg-card p-4 text-center">
            <p className="text-[10px] font-medium text-muted-foreground uppercase">Total (inc GST)</p>
            <p className="text-lg font-bold font-mono mt-1">${fmt(pricing.totalIncGST)}</p>
          </div>
          <div className="rounded-lg border border-border bg-card p-4 text-center">
            <p className="text-[10px] font-medium text-muted-foreground uppercase">Profit</p>
            <p className="text-lg font-bold font-mono text-emerald-400 mt-1">${fmt(pricing.profit)}</p>
          </div>
        </div>
      )}

      {/* Centrefit vs subcontractor split */}
      {pricing?.subcontract && pricing?.ours && (
        <div className="mt-3 rounded-lg border border-indigo-500/30 bg-indigo-500/5 px-4 py-3 grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
          <div><p className="text-[10px] text-muted-foreground uppercase">Centrefit scope (ex GST)</p><p className="font-mono font-semibold mt-0.5">${fmt(pricing.ours.exGST)}</p></div>
          <div><p className="text-[10px] text-muted-foreground uppercase">{pricing.subcontract.label}{pricing.subcontract.contractor ? ` — ${pricing.subcontract.contractor}` : ""} (ex GST)</p><p className="font-mono font-semibold mt-0.5">${fmt(pricing.subcontract.sell)}</p></div>
          <div><p className="text-[10px] text-muted-foreground uppercase">Their cost</p><p className="font-mono mt-0.5">${fmt(pricing.subcontract.cost)}</p></div>
          <div><p className="text-[10px] text-muted-foreground uppercase">Margin on their scope</p><p className="font-mono text-emerald-400 mt-0.5">${fmt(pricing.subcontract.sell - pricing.subcontract.cost)}{pricing.subcontract.marginPercent != null ? ` (${pricing.subcontract.marginPercent}%)` : ""}</p></div>
        </div>
      )}

      {/* Plan moved after the quote's counts were taken */}
      {planDrift.length > 0 && (
        <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-500">
              Plan {linkedPlan?.revision ? `Rev ${linkedPlan.revision} ` : ""}differs from this quote — {planDrift.length} device type{planDrift.length === 1 ? "" : "s"}
            </p>
            {linkedPlan?.updated_at && (
              <p className="text-[11px] text-muted-foreground">Plan saved {new Date(linkedPlan.updated_at).toLocaleString("en-AU", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })}</p>
            )}
          </div>
          <ul className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
            {planDrift.map((d) => (
              <li key={d.code} className="flex items-baseline justify-between gap-3">
                <span className="truncate">{d.legend}</span>
                <span className="font-mono text-xs tabular-nums whitespace-nowrap">plan <strong>{d.plan}</strong> · quote <strong>{d.quote}</strong></span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-muted-foreground">
            {driftOverridden
              ? "Overridden with a reason in the wizard."
              : quote.status === "draft"
                ? "Open the editor and use “Reload counts from plan” on the Rules step, or override with a reason on the Summary step."
                : quote.status === "accepted"
                  ? "This quote is accepted — anything the plan added since needs a variation. Duplicate the quote and reload counts from the plan to price it."
                  : "Revert to Draft (or Duplicate), reload counts from the plan, then resend."}
          </p>
        </div>
      )}

      {/* Electrician — what the sparky quoted, split the way they invoice it
          (Mitchell, 27 Nov 2026: Sue / Mark check their invoices against this).
          From the pricing snapshot when the quote was saved after the split;
          older quotes fall back to the columns (one figure, unsplit). */}
      {(() => {
        const snap = pricing?.electrician as { roughIn: number; fitOff: number; other: number; cost: number; sell: number; multiplier: number } | undefined;
        const total = Number(snap?.cost ?? quote.electrician_cost ?? 0);
        if (!(total > 0)) return null;
        const ri = Number(snap?.roughIn ?? quote.electrician_rough_in_cost ?? 0);
        const fo = Number(snap?.fitOff ?? quote.electrician_fit_off_cost ?? 0);
        // "Other" is only what was typed into the Other row (snapshot). For
        // quotes saved before the split the columns hold just RI/FO and the
        // old total is whatever we quoted on — never show that gap as a line.
        const other = snap ? Number(snap.other ?? 0) : 0;
        const unsplit = ri === 0 && fo === 0;
        const theirTotal = snap ? total : Math.round((ri + fo) * 100) / 100;
        const incGst = (n: number) => Math.round(n * 110) / 100;
        const Amt = ({ label, value, bold = false }: { label: string; value: number; bold?: boolean }) => (
          <div>
            <p className="text-[10px] text-muted-foreground uppercase">{label}</p>
            <p className={`font-mono mt-0.5 ${bold ? "font-semibold" : ""}`}>${fmt(value)} <span className="text-[10px] text-muted-foreground font-sans">ex</span></p>
            <p className="font-mono text-xs text-muted-foreground">${fmt(incGst(value))} <span className="text-[10px] font-sans">inc GST</span></p>
          </div>
        );
        const covering = [quote.elec_doing_rough_in ? "rough in" : null, quote.elec_doing_fit_off ? "fit off" : null].filter(Boolean).join(" + ");
        return (
          <div className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/5 px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-amber-500">Electrician&apos;s quoted amounts — check their invoices against these</p>
              {covering && <p className="text-[11px] text-muted-foreground">Electrician doing our {covering}</p>}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
              {unsplit ? (
                <Amt label="Electrician quotation (not split)" value={total} bold />
              ) : (
                <>
                  <Amt label="Rough In" value={ri} bold />
                  <Amt label="Fit Off" value={fo} bold />
                  {other > 0 && <Amt label="Other electrical" value={other} />}
                  <Amt label="Their total" value={theirTotal} />
                </>
              )}
            </div>
          </div>
        );
      })()}

      {/* Devices summary */}
      {activeDevices.length > 0 && (
        <div className="mt-5 rounded-lg border border-border bg-card p-4">
          <p className="text-xs font-medium text-muted-foreground uppercase mb-2">Devices</p>
          <div className="flex flex-wrap gap-2">
            {activeDevices.map(([code, count]) => {
              const dt = DEVICE_TYPES.find((d) => d.code === code);
              return (
                <span key={code} className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium">
                  {count}x {dt?.legend || code}
                </span>
              );
            })}
          </div>
        </div>
      )}

      {/* BOM — collapsible per category, default collapsed */}
      <div className="mt-6">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">Bill of Materials</h2>
        {Array.from(bomByCategory).map(([category, items]) => {
          const catSell = items.reduce((s: number, i: any) => s + i.sell_price * i.quantity, 0);
          return (
            <details key={category} className="mb-4 group rounded-lg border border-border overflow-hidden">
              <summary className="flex items-center justify-between bg-muted/50 px-4 py-2.5 cursor-pointer list-none select-none hover:bg-muted/70 transition-colors">
                <div className="flex items-center gap-2">
                  <svg
                    className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open:rotate-90"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{category}</h3>
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{items.length}</span>
                </div>
                <span className="text-xs font-mono text-muted-foreground">${fmt(catSell)}</span>
              </summary>
              <div className="divide-y divide-border border-t border-border">
                {items.map((item: any) => (
                  <div key={item.id} className="px-4 py-3 flex flex-col gap-1.5 lg:flex-row lg:items-start lg:justify-between lg:gap-4">
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-medium lg:truncate">{item.product_name}</p>
                        {item.auto_added && <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-medium text-primary">Auto</span>}
                      </div>
                      <div className="flex items-center gap-3 mt-0.5">
                        {item.sku && <span className="text-[11px] text-muted-foreground font-mono">{item.sku}</span>}
                        {item.supplier && <span className="text-[11px] text-muted-foreground">{item.supplier}</span>}
                      </div>
                    </div>
                    <div className="flex items-center justify-between lg:justify-end gap-4 lg:shrink-0 text-right">
                      <span className="lg:hidden text-xs font-mono text-muted-foreground">{item.quantity} × ${fmt(item.sell_price)}</span>
                      <span className="hidden lg:block text-sm font-mono w-10 text-center">{item.quantity}</span>
                      <span className="hidden lg:block text-xs font-mono text-muted-foreground w-20">${fmt(item.sell_price)}</span>
                      <span className="text-sm font-mono font-medium lg:w-24">${fmt(item.sell_price * item.quantity)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          );
        })}
      </div>

      {/* Labour */}
      {quote.labour_data && (
        <div className="mt-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">Labour</h2>
          {(quote.labour_data.sections || []).map((section: any) => (
            section.totalSell > 0 && (
              <details key={section.name} className="mb-3 group rounded-lg border border-border overflow-hidden">
                <summary className="flex items-center justify-between bg-muted/50 px-4 py-2.5 cursor-pointer list-none select-none hover:bg-muted/70 transition-colors">
                  <div className="flex items-center gap-2">
                    <svg
                      className="h-3.5 w-3.5 text-muted-foreground transition-transform group-open:rotate-90"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <polyline points="9 18 15 12 9 6" />
                    </svg>
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{section.name}</h3>
                  </div>
                  <div className="flex items-center gap-4 text-xs font-mono text-muted-foreground">
                    <span>{section.totalHours}h</span>
                    <span>${fmt(section.totalSell)}</span>
                  </div>
                </summary>
                <div className="divide-y divide-border border-t border-border">
                  {(section.items || []).filter((i: any) => i.hours > 0).map((item: any, ii: number) => (
                    <div key={ii} className="flex items-center justify-between px-4 py-2">
                      <div>
                        <p className="text-sm">{item.name}</p>
                        <p className="text-[10px] text-muted-foreground">{item.formula}</p>
                      </div>
                      <div className="flex items-center gap-4 text-sm font-mono">
                        <span className="text-muted-foreground">{item.hours}{item.isDollarInput ? '' : item.unitLabel ? ` ${item.unitLabel}` : 'h'}</span>
                        <span className="w-20 text-right">${fmt(item.isDollarInput ? item.hours : item.unitRate ? item.hours * item.unitRate : item.hours * (quote.labour_data.sellRate || 150))}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </details>
            )
          ))}
        </div>
      )}

      {/* Extras */}
      {extras.length > 0 && (
        <div className="mt-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">Extras</h2>
          <div className="rounded-lg border border-border overflow-hidden divide-y divide-border">
            {extras.map((extra: any) => (
              <div key={extra.id} className="flex flex-col gap-1 lg:flex-row lg:items-center lg:justify-between px-4 py-2.5">
                <span className="text-sm">{extra.description}</span>
                <div className="flex justify-between lg:justify-end gap-6 text-sm font-mono">
                  <span className="text-muted-foreground lg:w-24 lg:text-right">Cost ${fmt(extra.cost)}</span>
                  <span className="lg:w-24 lg:text-right">Sell ${fmt(extra.sell)}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Internal breakdown */}
      {pricing && (
        <div className="mt-6">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-muted-foreground mb-3">Pricing Breakdown</h2>
          {isProgress ? (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="rounded-lg border border-border bg-card p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">PP1 — Cost Recovery</h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">Parts</span><span className="font-mono">${fmt(pricing.pp1.partsCost)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Labour</span><span className="font-mono">${fmt(pricing.pp1.labourCost)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Callout</span><span className="font-mono">${fmt(pricing.pp1.callout)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Incidentals</span><span className="font-mono">${fmt(pricing.pp1.incidentals)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Admin</span><span className="font-mono">${fmt(pricing.pp1.admin)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Extras</span><span className="font-mono">${fmt(pricing.pp1.extrasCost)}</span></div>
                  {manualSplit(pricing) && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Manual adjustment</span><span className="font-mono">{manualSplit(pricing)!.adjustment >= 0 ? "+" : "−"}${fmt(Math.abs(manualSplit(pricing)!.adjustment))}</span></div>
                  )}
                  <div className="flex justify-between border-t border-border pt-2 font-medium"><span>PP1 Total (ex GST)</span><span className="font-mono">${fmt(pricing.pp1.total)}</span></div>
                </div>
              </div>
              <div className="rounded-lg border border-border bg-card p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3">PP2 — Margin</h3>
                <div className="space-y-2 text-sm">
                  <div className="flex justify-between"><span className="text-muted-foreground">Parts</span><span className="font-mono">${fmt(pricing.pp2.partsProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Labour</span><span className="font-mono">${fmt(pricing.pp2.labourProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Fixed</span><span className="font-mono">${fmt(pricing.pp2.fixedProfit)}</span></div>
                  <div className="flex justify-between"><span className="text-muted-foreground">Extras</span><span className="font-mono">${fmt(pricing.pp2.extrasProfit)}</span></div>
                  {((pricing.pp2 as { uplift?: number }).uplift ?? 0) > 0.005 && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Uplift</span><span className="font-mono">${fmt((pricing.pp2 as { uplift?: number }).uplift ?? 0)}</span></div>
                  )}
                  {manualSplit(pricing) && (
                    <div className="flex justify-between"><span className="text-muted-foreground">Manual adjustment</span><span className="font-mono">{manualSplit(pricing)!.adjustment >= 0 ? "−" : "+"}${fmt(Math.abs(manualSplit(pricing)!.adjustment))}</span></div>
                  )}
                  <div className="flex justify-between border-t border-border pt-2 font-medium"><span>PP2 Total (ex GST)</span><span className="font-mono">${fmt(pricing.pp2.total)}</span></div>
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-border bg-card p-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
                <div><p className="text-[10px] text-muted-foreground uppercase">Materials</p><p className="font-mono mt-0.5">Cost ${fmt(pricing.materials.cost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(pricing.materials.sell)}</p></div>
                <div><p className="text-[10px] text-muted-foreground uppercase">Labour</p><p className="font-mono mt-0.5">Cost ${fmt(pricing.labour.totalCost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(pricing.labour.totalSell)}</p></div>
                <div><p className="text-[10px] text-muted-foreground uppercase">Fixed</p><p className="font-mono mt-0.5">Cost ${fmt(pricing.fixedCosts.totalCost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(pricing.fixedCosts.totalSell)}</p></div>
                <div><p className="text-[10px] text-muted-foreground uppercase">Extras</p><p className="font-mono mt-0.5">Cost ${fmt(pricing.extras.cost)}</p><p className="font-mono text-muted-foreground">Sell ${fmt(pricing.extras.sell)}</p></div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Supplier pricing — desktop only. Never managed from a phone. */}
      <div className="hidden lg:block">
        <SupplierPricing
          quoteId={quote.id}
          lineItems={lineItems.map((li: any) => ({
            id: li.id,
            product_name: li.product_name,
            sku: li.sku,
            quantity: li.quantity,
            cost_price: Number(li.cost_price ?? 0),
            markup: Number(li.markup ?? 0),
            sell_price: Number(li.sell_price ?? 0),
            rfq_sent_at: li.rfq_sent_at ?? null,
            cost_confirmed_at: li.cost_confirmed_at ?? null,
            supplier_id: li.quote_products?.supplier_id ?? null,
            supplier_name: li.quote_products?.suppliers?.name ?? null,
            supplier_email: li.quote_products?.suppliers?.email ?? null,
            product_cost_updated_at: li.quote_products?.cost_updated_at ?? null,
          }))}
        />
      </div>

      {/* Builders tendering + who pays */}
      <QuoteBuilders
        quoteId={quote.id}
        quoteStatus={quote.status}
        siteId={quote.site_id ?? null}
        siteBuilders={siteBuilders}
        tender={tender}
        billTo={quote.bill_to_party === "builder" ? "builder" : "owner"}
        acceptedBuilderId={quote.accepted_builder_id ?? null}
        appUrl={process.env.NEXT_PUBLIC_APP_URL || "https://crm.centrefit.com.au"}
      />

      {/* Invoices */}
      <QuoteInvoices
        quoteId={quote.id}
        quoteStatus={quote.status}
        quoteType={(quote.quote_type as "full" | "progress") || "full"}
        pricing={pricing}
        invoices={invoices}
        billTo={quote.bill_to_party === "builder" ? "builder" : "owner"}
      />

      <div className="mt-6">
        <DocumentActivityTimeline documentType="quote" documentId={quote.id} />
      </div>

      <p className="mt-6 text-xs text-muted-foreground">Created {new Date(quote.created_at).toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
    </div>
  );
}

/** Negotiated total typed on the Summary step (pricing_snapshot.override, 2026-10-01). */
function priceOverride(pricing: unknown): { exGST: number; listExGST: number; saving: number } | null {
  const o = (pricing as { override?: { exGST?: number; listExGST?: number; saving?: number } } | null)?.override;
  return o && Number(o.exGST) > 0
    ? { exGST: Number(o.exGST), listExGST: Number(o.listExGST ?? 0), saving: Number(o.saving ?? 0) }
    : null;
}

/** PP1 set by hand on the Summary step (pricing_snapshot.split, 2026-09-15):
 *  the cards above are still the cost/margin split, so the amount moved
 *  between them is shown as a line each side. */
function manualSplit(pricing: unknown): { adjustment: number; costPp1: number } | null {
  const split = (pricing as { split?: { mode?: string; adjustment?: number; costPp1?: number } } | null)?.split;
  return split?.mode === "manual" && typeof split.adjustment === "number"
    ? { adjustment: split.adjustment, costPp1: Number(split.costPp1 ?? 0) }
    : null;
}
