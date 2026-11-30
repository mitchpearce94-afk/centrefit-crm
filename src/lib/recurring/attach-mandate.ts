import "server-only";
import { createPayment, getCustomerBankAccount, getMandate } from "@/lib/gocardless/client";
import { activatePlan } from "@/lib/recurring/activate-plan";
import { addDaysISO, fmtAUDate, proRataMonthly } from "@/lib/recurring/prorata";
import { brisbaneDateISO } from "@/lib/dates";
import { getAuthedClient } from "@/lib/xero/client";
import { authoriseXeroInvoice, createXeroInvoice, type XeroLineItemInput } from "@/lib/xero/invoices";
import type { createServiceRoleClient } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

/**
 * Attach a mandate the customer has ALREADY signed (for another club / plan)
 * to a plan that is still waiting on a signup, then activate it.
 *
 * Why: multi-club owners (Bravofit / Planet Fitness, Nov 2026) will sign one
 * direct-debit authority, not one per club. Veyla runs one mandate per
 * account; this is the Centrefit equivalent. The plan keeps everything else
 * per site — its own Xero RepeatingInvoice on the entity-named contact and
 * its own GoCardless subscription — so cancel / edit / payout matching work
 * exactly as before. Only the mandate is shared.
 *
 * Billing day: `firstInvoiceDate` is the first regular invoice + debit and
 * sets the day of month from then on (activatePlan drives both the Xero RI
 * and the GC subscription from it).
 *
 * Pro-rata stub: when the service started before that day, a one-off Xero
 * invoice (AUTHORISED, due on the billing day) covers service start → the day
 * before the first regular invoice, pro-rata by calendar month, and a one-off
 * GoCardless payment collects it on the billing day. Yearly services are not
 * pro-rated — they bill in full on the first regular invoice.
 */
export interface AttachMandateInput {
  mandateId: string;
  /** First regular invoice/debit date (YYYY-MM-DD, today or later). */
  firstInvoiceDate: string;
  yearlyFirstInvoiceDate?: string | null;
  /** Day the service actually started. Before firstInvoiceDate → pro-rata stub. Null = no stub. */
  serviceStartDate: string | null;
  staffId: string | null;
}

export interface ProRataStub {
  invoiceId: string;
  invoiceNumber: string | null;
  total: number;
  from: string;
  to: string;
  days: number;
  chargeDate: string | null;
  gcPaymentId: string | null;
  status: "authorised" | "draft";
}

export type AttachMandateResult =
  | {
      ok: true;
      planId: string;
      mandate: { id: string; accountHolder: string | null; bankName: string | null; last4: string | null };
      prorata: ProRataStub | null;
      warnings: string[];
      suggestedEmail: string | null;
    }
  | { ok: false; planId: string; reason: string };

const ATTACHABLE = new Set(["pending_mandate", "draft", "failed"]);
const DEAD_MANDATE = new Set(["cancelled", "failed", "expired", "blocked"]);

export async function attachExistingMandate(
  svc: ServiceClient,
  planId: string,
  input: AttachMandateInput,
): Promise<AttachMandateResult> {
  try {
    return await attachInner(svc, planId, input);
  } catch (err) {
    return { ok: false, planId, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function attachInner(svc: ServiceClient, planId: string, input: AttachMandateInput): Promise<AttachMandateResult> {
  const { data: plan } = await svc
    .from("recurring_plans")
    .select(`
      id, status, gc_mandate_id, notes, prorata_invoice_id, customer_id, site_id,
      customers(id, name, billing_email, customer_contacts(email, is_primary)),
      customer_sites(id, name, billing_email)
    `)
    .eq("id", planId)
    .maybeSingle();
  if (!plan) return { ok: false, planId, reason: "plan_not_found" };
  if (!ATTACHABLE.has(plan.status)) {
    return { ok: false, planId, reason: `plan is ${plan.status} — only pending, draft or failed plans can take an existing mandate` };
  }
  if (plan.gc_mandate_id && plan.gc_mandate_id !== input.mandateId) {
    return { ok: false, planId, reason: `plan already carries mandate ${plan.gc_mandate_id} — retry activation instead` };
  }

  const mandate = await getMandate(input.mandateId);
  if (DEAD_MANDATE.has(mandate.status)) {
    return { ok: false, planId, reason: `mandate ${input.mandateId} is ${mandate.status} and cannot be charged` };
  }
  let accountHolder: string | null = null;
  let bankName: string | null = null;
  let last4: string | null = null;
  try {
    const ba = await getCustomerBankAccount(mandate.links.customer_bank_account);
    accountHolder = ba.account_holder_name;
    bankName = ba.bank_name;
    last4 = ba.account_number_ending;
  } catch {
    /* bank detail is for the audit note only */
  }

  const customer = Array.isArray(plan.customers) ? plan.customers[0] : plan.customers;
  const site = Array.isArray(plan.customer_sites) ? plan.customer_sites[0] : plan.customer_sites;
  const siteName: string | null = site?.name ?? null;

  const today = brisbaneDateISO();
  const first = input.firstInvoiceDate >= today ? input.firstInvoiceDate : today;
  const noteLine =
    `${fmtAUDate(today)}: existing mandate ${input.mandateId} attached` +
    ` (${accountHolder ?? "account holder unknown"}${last4 ? ` ••${last4}` : ""}${bankName ? `, ${bankName}` : ""});` +
    ` regular billing from ${fmtAUDate(first)}` +
    (input.serviceStartDate ? `, service start ${fmtAUDate(input.serviceStartDate)}.` : ".");

  const { error: updErr } = await svc
    .from("recurring_plans")
    .update({
      gc_mandate_id: input.mandateId,
      gc_customer_id: mandate.links.customer,
      // activatePlan flips this to active once the RI + subscription exist.
      status: "pending_mandate",
      first_invoice_date: first,
      yearly_first_invoice_date: input.yearlyFirstInvoiceDate ?? null,
      service_start_date: input.serviceStartDate,
      mandate_attached_at: new Date().toISOString(),
      mandate_attached_by: input.staffId,
      signup_link_url: null,
      activation_error: null,
      notes: [plan.notes, noteLine].filter(Boolean).join("\n").slice(0, 1000),
    })
    .eq("id", planId);
  if (updErr) return { ok: false, planId, reason: `could not save mandate on the plan: ${updErr.message}` };

  const act = await activatePlan(svc, planId);
  if (!act.ok) {
    // Mandate is on the plan; the stuck-activation banner + retry cron take it
    // from here, same as a signed-but-unactivated plan.
    return { ok: false, planId, reason: `mandate attached but activation failed: ${act.reason}. Retry from the plan page.` };
  }

  const primary =
    customer?.customer_contacts?.find((c: { is_primary: boolean | null }) => c.is_primary) ??
    customer?.customer_contacts?.[0];
  const suggestedEmail: string | null =
    site?.billing_email || customer?.billing_email || primary?.email || null;

  const warnings: string[] = [];
  let prorata: ProRataStub | null = null;
  if (input.serviceStartDate && input.serviceStartDate < first && !plan.prorata_invoice_id) {
    try {
      const r = await raiseProRataStub(svc, planId, {
        from: input.serviceStartDate,
        to: addDaysISO(first, -1),
        firstInvoiceDate: first,
        mandateId: input.mandateId,
        mandateFloor: mandate.next_possible_charge_date ?? null,
        staffId: input.staffId,
        siteName,
        customerId: plan.customer_id,
        siteId: plan.site_id,
      });
      prorata = r.stub;
      warnings.push(...r.warnings);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Plan is active, but the pro-rata invoice was NOT raised: ${msg}. Raise it by hand as an ad-hoc invoice.`);
      await svc
        .from("recurring_plans")
        .update({ notes: [plan.notes, noteLine, `Pro-rata stub failed: ${msg}`].filter(Boolean).join("\n").slice(0, 1000) })
        .eq("id", planId);
    }
  }

  return {
    ok: true,
    planId,
    mandate: { id: input.mandateId, accountHolder, bankName, last4 },
    prorata,
    warnings,
    suggestedEmail,
  };
}

export interface StubInput {
  from: string;
  to: string;
  firstInvoiceDate: string;
  mandateId: string;
  mandateFloor: string | null;
  staffId: string | null;
  siteName: string | null;
  customerId: string;
  siteId: string | null;
}

/**
 * One-off Xero invoice + one-off GoCardless payment for the stub period.
 * Monthly items only; each gets its own line so the customer sees what the
 * partial charge is for. Unit amounts go to Xero ex GST (plan prices are inc).
 * The GC payment uses Xero's computed total so the debit always equals the
 * invoice to the cent.
 */
export async function raiseProRataStub(
  svc: ServiceClient,
  planId: string,
  s: StubInput,
): Promise<{ stub: ProRataStub | null; warnings: string[] }> {
  const warnings: string[] = [];

  const { data: fresh } = await svc
    .from("recurring_plans")
    .select("xero_contact_id")
    .eq("id", planId)
    .single();
  const xeroContactId = fresh?.xero_contact_id as string | null;
  if (!xeroContactId) throw new Error("plan has no Xero contact after activation");

  const { data: items } = await svc
    .from("recurring_plan_items")
    .select("service_name, price_inc_gst, frequency, account_code, quantity")
    .eq("recurring_plan_id", planId);
  const monthly = (items ?? []).filter((i) => i.frequency === "monthly");
  if (monthly.length === 0) return { stub: null, warnings };

  const lines: XeroLineItemInput[] = [];
  let days = 0;
  for (const it of monthly) {
    const qty = it.quantity ?? 1;
    const inc = Number(it.price_inc_gst) * qty;
    const pr = proRataMonthly(inc, s.from, s.to);
    if (pr.amount <= 0) continue;
    days = pr.days;
    lines.push({
      description:
        `${it.service_name}${qty > 1 ? ` × ${qty}` : ""} — pro-rata ${fmtAUDate(s.from)} to ${fmtAUDate(s.to)}` +
        ` (${pr.days} days; service start to the first regular invoice on ${fmtAUDate(s.firstInvoiceDate)})`,
      quantity: 1,
      unitAmount: Math.round((pr.amount / 1.1) * 100) / 100,
      accountCode: it.account_code,
    });
  }
  if (lines.length === 0) return { stub: null, warnings };

  const { client: xero, conn } = await getAuthedClient(svc);
  const created = await createXeroInvoice({
    xero,
    tenantId: conn.tenant_id,
    xeroContactId,
    lineItems: lines,
    reference: `Plan ${planId.slice(0, 8)} pro-rata`,
    dueDate: new Date(s.firstInvoiceDate),
    siteName: s.siteName,
  });

  let status: "authorised" | "draft" = "authorised";
  let onlineUrl: string | null = null;
  try {
    const a = await authoriseXeroInvoice(xero, conn.tenant_id, created.invoiceID);
    onlineUrl = a.onlineInvoiceUrl;
  } catch (err) {
    status = "draft";
    warnings.push(
      `Pro-rata invoice ${created.invoiceNumber ?? created.invoiceID} was created but could not be authorised in Xero: ${err instanceof Error ? err.message : String(err)}. Authorise it from the invoice page; no debit was scheduled.`,
    );
  }

  const gst = Number((created.total - created.subTotal).toFixed(2));
  const description = `Pro-rata recurring services — ${s.siteName ?? "site"} — ${fmtAUDate(s.from)} to ${fmtAUDate(s.to)} (service start to first regular invoice ${fmtAUDate(s.firstInvoiceDate)})`;
  const { data: inserted, error: insErr } = await svc
    .from("invoices")
    .insert({
      invoice_type: "adhoc",
      customer_id: s.customerId,
      site_id: s.siteId,
      xero_contact_id: xeroContactId,
      bill_to_name: created.contactName,
      bill_to_party: "owner",
      description,
      line_items: lines,
      subtotal: created.subTotal,
      gst,
      total: created.total,
      amount_due: created.amountDue,
      amount_paid: Math.max(0, created.total - created.amountDue),
      status,
      xero_invoice_id: created.invoiceID,
      xero_invoice_number: created.invoiceNumber,
      xero_online_url: onlineUrl,
      xero_last_synced_at: new Date().toISOString(),
      issued_at: new Date().toISOString(),
      due_date: created.dueDate ?? s.firstInvoiceDate,
      created_by: s.staffId,
      auto_created: true,
    })
    .select("id")
    .single();
  if (insErr || !inserted) {
    throw new Error(`Xero invoice ${created.invoiceNumber ?? created.invoiceID} exists but the CRM row failed: ${insErr?.message ?? "unknown"}`);
  }

  let gcPaymentId: string | null = null;
  let chargeDate: string | null = null;
  if (status === "authorised") {
    chargeDate = s.mandateFloor && s.mandateFloor > s.firstInvoiceDate ? s.mandateFloor : s.firstInvoiceDate;
    try {
      const pay = await createPayment(
        {
          amount: Math.round(created.total * 100),
          currency: "AUD",
          charge_date: chargeDate,
          description: `${s.siteName ?? "Recurring services"} — pro-rata ${fmtAUDate(s.from)} to ${fmtAUDate(s.to)}`.slice(0, 100),
          metadata: {
            plan_id: planId,
            kind: "prorata",
            invoice: (created.invoiceNumber ?? created.invoiceID).slice(0, 100),
          },
          links: { mandate: s.mandateId },
        },
        `prorata-${planId}`,
      );
      gcPaymentId = pay.id;
      chargeDate = pay.charge_date ?? chargeDate;
    } catch (err) {
      warnings.push(
        `Pro-rata invoice ${created.invoiceNumber ?? created.invoiceID} is authorised but the GoCardless debit was not created: ${err instanceof Error ? err.message : String(err)}. Collect it manually.`,
      );
      chargeDate = null;
    }
  }

  await svc
    .from("recurring_plans")
    .update({ prorata_invoice_id: inserted.id, prorata_gc_payment_id: gcPaymentId })
    .eq("id", planId);

  return {
    stub: {
      invoiceId: inserted.id,
      invoiceNumber: created.invoiceNumber,
      total: created.total,
      from: s.from,
      to: s.to,
      days,
      chargeDate,
      gcPaymentId,
      status,
    },
    warnings,
  };
}

/**
 * Webhook path: the customer signed a NEW mandate on a plan that carries a
 * `service_start_date` (set in the wizard / on the plan page, e.g. the Bravofit
 * group link of 30 Nov 2026). Same stub as the attach path, driven from the
 * plan row. No-op when there is nothing to pro-rata or it is already done.
 */
export async function raiseProRataStubForPlan(
  svc: ServiceClient,
  planId: string,
): Promise<{ stub: ProRataStub | null; warnings: string[] }> {
  const { data: plan } = await svc
    .from("recurring_plans")
    .select("id, customer_id, site_id, gc_mandate_id, first_invoice_date, service_start_date, prorata_invoice_id, customer_sites(name)")
    .eq("id", planId)
    .maybeSingle();
  if (!plan || !plan.gc_mandate_id || !plan.service_start_date || !plan.first_invoice_date || plan.prorata_invoice_id) {
    return { stub: null, warnings: [] };
  }
  if (plan.service_start_date >= plan.first_invoice_date) return { stub: null, warnings: [] };
  let floor: string | null = null;
  try {
    floor = (await getMandate(plan.gc_mandate_id)).next_possible_charge_date ?? null;
  } catch {
    /* GC rejects an impossible date; surfaced as a warning by createPayment */
  }
  const site = Array.isArray(plan.customer_sites) ? plan.customer_sites[0] : plan.customer_sites;
  return raiseProRataStub(svc, planId, {
    from: plan.service_start_date,
    to: addDaysISO(plan.first_invoice_date, -1),
    firstInvoiceDate: plan.first_invoice_date,
    mandateId: plan.gc_mandate_id,
    mandateFloor: floor,
    staffId: null,
    siteName: site?.name ?? null,
    customerId: plan.customer_id,
    siteId: plan.site_id,
  });
}
