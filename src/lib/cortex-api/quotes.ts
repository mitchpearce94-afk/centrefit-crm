import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { one } from "./jobs";

/**
 * Quote shaping + helpers for Mark's Cortex CRM API (docs/cortex-api.md).
 * Sell-side only: the one money field is `pricing_snapshot->>totalExGST`;
 * no cost, markup, margin or supplier columns are ever selected here.
 */

export const CRM_BASE = "https://crm.centrefit.com.au";
export const quoteUrl = (id: string) => `${CRM_BASE}/quoting/${id}`;

export const QUOTE_SELECT =
  "id, ref, status, quote_type, quote_mode, client_name, site_name, site_address, customer_id, site_id, job_id, " +
  "sent_at, sent_to_email, accepted_at, declined_at, expires_at, followup_sent_at, followup_count, " +
  "pp1_paid, pp2_paid, sent_as_proposal, bill_to_party, closed_reason, created_at, updated_at, " +
  "total:pricing_snapshot->>totalExGST, " +
  "job:jobs(id, number), customer:customers(id, name, customer_contacts(name, email, is_primary))";

type Rel<T> = T | T[] | null | undefined;

export interface QuoteRow {
  id: string; ref: string; status: string; quote_type: string | null; quote_mode: string | null;
  client_name: string | null; site_name: string | null; site_address: string | null;
  customer_id: string | null; site_id: string | null; job_id: string | null;
  sent_at: string | null; sent_to_email: string | null; accepted_at: string | null; declined_at: string | null; expires_at: string | null;
  followup_sent_at: string | null; followup_count: number | null;
  pp1_paid: boolean | null; pp2_paid: boolean | null; sent_as_proposal: boolean | null; bill_to_party: string | null;
  closed_reason: string | null; created_at: string; updated_at: string; total: string | number | null;
  job: Rel<{ id: string; number: string }>;
  customer: Rel<{ id: string; name: string; customer_contacts: Rel<{ name: string | null; email: string | null; is_primary: boolean | null }> }>;
}

/** Every quote status the CRM knows; the Cortex API may set any of them (Mitchell, 8 Dec 2026). */
export const QUOTE_STATUSES = ["draft", "sent", "accepted", "declined", "lost", "superseded", "expired"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

/** Past expiry and never answered = shown as expired everywhere in the CRM. */
export function isExpiredQuote(q: { status: string; expires_at: string | null }, now = Date.now()): boolean {
  if (q.status === "expired") return true;
  return !!q.expires_at && Date.parse(q.expires_at) < now && (q.status === "draft" || q.status === "sent");
}

export function shapeQuote(q: QuoteRow) {
  const job = one(q.job);
  const customer = one(q.customer);
  const contacts = customer ? (Array.isArray(customer.customer_contacts) ? customer.customer_contacts : customer.customer_contacts ? [customer.customer_contacts] : []) : [];
  const primary = contacts.find((c) => c.is_primary) ?? contacts[0] ?? null;
  const expired = isExpiredQuote(q);
  return {
    id: q.id,
    ref: q.ref,
    url: quoteUrl(q.id),
    status: q.status,
    display_status: expired && q.status !== "expired" ? "expired" : q.status,
    type: q.quote_type,
    mode: q.quote_mode,
    client: q.client_name,
    site: q.site_name,
    site_address: q.site_address,
    customer: customer ? { id: customer.id, name: customer.name } : null,
    customer_id: q.customer_id,
    site_id: q.site_id,
    contact: primary ? { name: primary.name, email: primary.email } : null,
    sent_to: q.sent_to_email,
    sent_at: q.sent_at,
    sent_as_proposal: !!q.sent_as_proposal,
    accepted_at: q.accepted_at,
    declined_at: q.declined_at,
    expires_at: q.expires_at,
    expired,
    closed_reason: q.closed_reason ?? null,
    followups: q.followup_count ?? 0,
    last_followup_at: q.followup_sent_at,
    total_ex_gst: q.total != null ? Number(q.total) : null,
    pp1_paid: !!q.pp1_paid,
    pp2_paid: !!q.pp2_paid,
    bill_to: q.bill_to_party,
    job: job?.number ?? null,
    job_url: job ? `${CRM_BASE}/jobs/${job.id}` : null,
    created_at: q.created_at,
    updated_at: q.updated_at,
  };
}

export type ShapedQuote = ReturnType<typeof shapeQuote>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "CF-2026-0116", "cf 2026 116", "0116", "116" (this year) → "CF-2026-0116". A UUID passes through. */
export function normaliseQuoteRef(raw: string): { ref?: string; id?: string } | null {
  const s = raw.trim();
  if (UUID.test(s)) return { id: s };
  const m = /^(?:cf)?[\s-]*(\d{4})?[\s-]*(\d{1,4})$/i.exec(s);
  if (!m) return null;
  const year = m[1] ?? String(new Date().getFullYear());
  return { ref: `CF-${year}-${m[2].padStart(4, "0")}` };
}

export async function fetchQuoteByRef(db: SupabaseClient, raw: string): Promise<QuoteRow | null> {
  const key = normaliseQuoteRef(raw);
  if (!key) return null;
  const q = db.from("quotes").select(QUOTE_SELECT);
  const { data } = key.id ? await q.eq("id", key.id).maybeSingle() : await q.eq("ref", key.ref as string).maybeSingle();
  return (data as unknown as QuoteRow | null) ?? null;
}

/** Line items and extras, sell side only. */
export async function fetchQuoteLines(db: SupabaseClient, quoteId: string) {
  const [lines, extras] = await Promise.all([
    db.from("quote_line_items")
      .select("product_name, sku, category, device_type_code, quantity, sell_price, customer_supplied, auto_added, kit_parent_product_id")
      .eq("quote_id", quoteId).order("sort_order"),
    db.from("quote_extras").select("category, description, sell, sort_order").eq("quote_id", quoteId).order("sort_order"),
  ]);
  return {
    lines: (lines.data ?? []).map((l) => ({
      name: l.product_name, sku: l.sku, category: l.category, device_type: l.device_type_code,
      qty: Number(l.quantity) || 0, unit_sell: Number(l.sell_price) || 0,
      line_sell: Math.round((Number(l.quantity) || 0) * (Number(l.sell_price) || 0) * 100) / 100,
      customer_supplied: !!l.customer_supplied, auto_added: !!l.auto_added, from_kit: !!l.kit_parent_product_id,
    })),
    extras: (extras.data ?? []).map((e) => ({ category: e.category, description: e.description, sell: Number(e.sell) || 0 })),
  };
}

/** Next free CF-<year>-NNNN (same allocator as the wizard and the duplicate route). */
async function nextQuoteRef(db: SupabaseClient): Promise<string> {
  const year = new Date().getFullYear();
  const prefix = `CF-${year}-`;
  const { data } = await db.from("quotes").select("ref").like("ref", `${prefix}%`);
  let n = 1;
  for (const q of data ?? []) {
    const m = /-(\d+)$/.exec(q.ref ?? "");
    if (m) { const v = parseInt(m[1], 10); if (!Number.isNaN(v) && v >= n) n = v + 1; }
  }
  return `${prefix}${String(n).padStart(4, "0")}`;
}

export interface CloneOptions {
  createdBy: string | null;
  /** Re-parent the copy to another customer (and optionally site). */
  customerId?: string | null;
  clientName?: string | null;
  siteId?: string | null;
  siteName?: string | null;
  siteAddress?: string | null;
}

/**
 * Clone a quote into a fresh draft on the same job. Carries sizing, device
 * counts, labour, pricing snapshot, scope, line items and extras; resets ref,
 * status and every send / accept / decline / payment / follow-up / expiry
 * field. Invoices and plan_files are NOT copied. Shared by
 * POST /api/quotes/[id]/duplicate (CRM UI) and POST /api/cortex/quotes/{ref}/revise.
 */
export async function cloneQuote(db: SupabaseClient, sourceId: string, opts: CloneOptions): Promise<{ id: string; ref: string } | { error: string; status: number }> {
  const { data: source, error: srcErr } = await db.from("quotes").select("*").eq("id", sourceId).single();
  if (srcErr || !source) return { error: "Quote not found", status: 404 };

  const {
    id: _id, ref: _ref, status: _status, sent_at: _sentAt, sent_to_email: _sentTo, response_token: _respTok,
    accepted_builder_id: _accBuilder, accepted_at: _acc, declined_at: _dec, pp1_paid: _p1, pp2_paid: _p2,
    pp1_paid_at: _p1At, pp2_paid_at: _p2At, auto_invoice_attempted_at: _autoAt, auto_invoice_error: _autoErr,
    followup_sent_at: _fuAt, followup_count: _fuCount, expires_at: _exp, closed_reason: _closed,
    created_at: _cAt, updated_at: _uAt, created_by: _cBy,
    ...carryOver
  } = source as Record<string, unknown>;
  void [_id, _ref, _status, _sentAt, _sentTo, _respTok, _accBuilder, _acc, _dec, _p1, _p2, _p1At, _p2At, _autoAt, _autoErr, _fuAt, _fuCount, _exp, _closed, _cAt, _uAt, _cBy];

  const reparent: Record<string, unknown> = {};
  if (opts.customerId) reparent.customer_id = opts.customerId;
  if (opts.clientName) reparent.client_name = opts.clientName;
  if (opts.siteId) reparent.site_id = opts.siteId;
  if (opts.siteName) reparent.site_name = opts.siteName;
  if (opts.siteAddress !== undefined && opts.siteAddress !== null) reparent.site_address = opts.siteAddress;

  let inserted: { id: string; ref: string } | null = null;
  let candidate = await nextQuoteRef(db);
  for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
    const payload = {
      ...carryOver, ...reparent,
      ref: candidate, status: "draft",
      sent_at: null, sent_to_email: null, response_token: null, accepted_builder_id: null,
      accepted_at: null, declined_at: null, pp1_paid: false, pp2_paid: false, pp1_paid_at: null, pp2_paid_at: null,
      auto_invoice_attempted_at: null, auto_invoice_error: null, followup_sent_at: null, followup_count: 0,
      expires_at: null, closed_reason: null, created_by: opts.createdBy,
    };
    const { data, error } = await db.from("quotes").insert(payload).select("id, ref").single();
    if (!error && data) { inserted = data as { id: string; ref: string }; break; }
    const unique = error?.code === "23505" || (error?.message ?? "").toLowerCase().includes("duplicate key");
    if (!unique) return { error: error?.message ?? "Insert failed", status: 500 };
    const m = /-(\d+)$/.exec(candidate);
    candidate = candidate.replace(/-(\d+)$/, `-${String(parseInt(m?.[1] ?? "0", 10) + 1).padStart(4, "0")}`);
  }
  if (!inserted) return { error: "Could not allocate a unique quote ref after 5 attempts", status: 500 };

  const { data: lineItems } = await db.from("quote_line_items").select("*").eq("quote_id", sourceId);
  if (lineItems?.length) {
    const rows = lineItems.map((li: Record<string, unknown>) => { const { id: _a, created_at: _b, quote_id: _c, ...rest } = li; void [_a, _b, _c]; return { ...rest, quote_id: inserted!.id }; });
    const { error } = await db.from("quote_line_items").insert(rows);
    if (error) { await db.from("quotes").delete().eq("id", inserted.id); return { error: `Line items copy failed: ${error.message}`, status: 500 }; }
  }
  const { data: extras } = await db.from("quote_extras").select("*").eq("quote_id", sourceId);
  if (extras?.length) {
    const rows = extras.map((e: Record<string, unknown>) => { const { id: _a, created_at: _b, quote_id: _c, ...rest } = e; void [_a, _b, _c]; return { ...rest, quote_id: inserted!.id }; });
    const { error } = await db.from("quote_extras").insert(rows);
    if (error) {
      await db.from("quote_line_items").delete().eq("quote_id", inserted.id);
      await db.from("quotes").delete().eq("id", inserted.id);
      return { error: `Extras copy failed: ${error.message}`, status: 500 };
    }
  }
  return inserted;
}
