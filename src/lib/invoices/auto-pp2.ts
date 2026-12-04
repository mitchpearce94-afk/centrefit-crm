import type { SupabaseClient } from "@supabase/supabase-js";
import { getAuthedClient } from "@/lib/xero/client";
import { findOrCreateContact } from "@/lib/xero/contacts";
import { parseBillTo, resolveBuilderContact } from "@/lib/invoices/bill-to";
import { buildQuoteReferenceLine, createXeroInvoice, type XeroLineItemInput } from "@/lib/xero/invoices";

export interface AutoPP2Result {
  created: { invoiceId: string; xeroInvoiceNumber: string | null; quoteId: string }[];
  skipped: { quoteId: string; reason: string }[];
  errors: { quoteId: string; message: string }[];
}

/**
 * Idempotent PP2 generator. Looks up every accepted progress quote linked to
 * the job and creates a PP2 draft invoice if one does not already exist.
 *
 * Runs as a side effect of any status transition into "Ready to Invoice".
 * Safe to call multiple times — duplicates are blocked by the existing PP2
 * lookup before any Xero call is made.
 */
/** Leave a system note on the job when PP2 did not generate, so a silent
 * skip is visible on the job page instead of only in the API response. */
async function noteSkips(supabase: SupabaseClient, jobId: string, result: AutoPP2Result) {
  const lines = [
    ...result.skipped.filter((s) => s.reason !== "PP2 already exists").map((s) => s.reason),
    ...result.errors.map((e) => `PP2 error: ${e.message}`),
  ];
  if (lines.length === 0) return;
  await supabase.from("job_notes").insert({
    job_id: jobId,
    content: `PP2 not generated — ${lines.join("; ")}`,
    type: "system",
  });
}

export async function tryCreatePP2ForJob(
  supabase: SupabaseClient,
  jobId: string,
): Promise<AutoPP2Result> {
  const result: AutoPP2Result = { created: [], skipped: [], errors: [] };

  const { data: job } = await supabase
    .from("jobs")
    .select("id, status:statuses(name)")
    .eq("id", jobId)
    .single();
  if (!job) {
    return result;
  }
  const statusName = Array.isArray(job.status) ? job.status[0]?.name : (job.status as { name: string } | null)?.name;
  if (statusName !== "Ready to Invoice") {
    return result;
  }

  // Every progress quote on the job. "Accepted" is the normal gate, but a
  // quote that already carries a live PP1 invoice was accepted in practice
  // even if nobody flipped its status (Noarlunga CF-2026-0068 sat in draft
  // with PP1 paid, so PP2 never generated — Mitchell, 2026-12-04).
  const { data: allQuotes } = await supabase
    .from("quotes")
    .select("*")
    .eq("job_id", jobId)
    .eq("quote_type", "progress");
  const quotes = [] as NonNullable<typeof allQuotes>;
  for (const q of allQuotes ?? []) {
    if (q.status === "accepted") { quotes.push(q); continue; }
    const { data: pp1 } = await supabase
      .from("invoices")
      .select("id")
      .eq("quote_id", q.id)
      .eq("invoice_type", "progress_pp1")
      .not("status", "eq", "void")
      .limit(1)
      .maybeSingle();
    if (pp1) {
      quotes.push(q);
    } else {
      result.skipped.push({ quoteId: q.id, reason: `Quote ${q.ref} is ${q.status} — accept it (or raise PP1) and PP2 will generate` });
    }
  }
  if (quotes.length === 0) {
    if ((allQuotes ?? []).length === 0) {
      result.skipped.push({ quoteId: "", reason: "No progress quote is linked to this job" });
    }
    await noteSkips(supabase, jobId, result);
    return result;
  }

  for (const quote of quotes) {
    try {
      const pricing = quote.pricing_snapshot as
        | { totalExGST?: number; pp1?: { total: number }; pp2?: { total: number } }
        | null;
      // PP2 completes the accepted quote's total: bill (total − PP1), not the
      // stored pp2.total — snapshots saved before 2026-08-01 carried a pp2
      // that was 5% (the uplift) short of reconciling with the headline
      // total the customer accepted.
      const totalEx = Number(pricing?.totalExGST ?? 0);
      const pp1Ex = Number(pricing?.pp1?.total ?? 0);
      const amount =
        totalEx > 0 && pp1Ex > 0
          ? Number((totalEx - pp1Ex).toFixed(2))
          : Number(pricing?.pp2?.total ?? 0);
      if (amount <= 0) {
        result.skipped.push({ quoteId: quote.id, reason: "No PP2 amount in pricing snapshot" });
        continue;
      }

      const { data: existing } = await supabase
        .from("invoices")
        .select("id")
        .eq("quote_id", quote.id)
        .eq("invoice_type", "progress_pp2")
        .not("status", "eq", "void")
        .maybeSingle();
      if (existing) {
        result.skipped.push({ quoteId: quote.id, reason: "PP2 already exists" });
        continue;
      }

      const { data: customer, error: custErr } = await supabase
        .from("customers")
        .select("id, name, abn, xero_contact_id, billing_email, customer_contacts(email, phone, is_primary)")
        .eq("id", quote.customer_id)
        .single();
      if (custErr || !customer) {
        result.errors.push({ quoteId: quote.id, message: "Customer not found" });
        continue;
      }

      const primary =
        customer.customer_contacts?.find((c: { is_primary: boolean }) => c.is_primary) ??
        customer.customer_contacts?.[0];

      // Pull site info so the invoice has a "Site:" header + the Xero contact
      // resolves to the per-site billing entity (matches the quote-driven flow
      // in lib/invoices/create-from-quote.ts).
      let siteRow: { id: string; name: string; address: string | null; suburb: string | null; state: string | null; postcode: string | null; xero_contact_id: string | null; billing_email: string | null } | null = null;
      if (quote.site_id) {
        const { data } = await supabase
          .from("customer_sites")
          .select("id, name, invoice_name, address, suburb, state, postcode, xero_contact_id, billing_email")
          .eq("id", quote.site_id)
          .maybeSingle();
        if (data) siteRow = data;
      }
      const siteHeader = siteRow || quote.site_name || quote.site_address
        ? `Site: ${[siteRow?.name ?? quote.site_name, siteRow ? [siteRow.address, siteRow.suburb, siteRow.state, siteRow.postcode].filter(Boolean).join(", ") : quote.site_address].filter(Boolean).join(" — ")}`
        : undefined;

      // Reference-only invoicing (Mitchell, 2026-07-16): the accepted quote
      // is the scope document — the invoice just points at it.
      const header = `Progress Payment 2 — On Completion (Quote ${quote.ref})`;
      const lineItems: XeroLineItemInput[] = buildQuoteReferenceLine({
        quoteRef: quote.ref,
        amount,
        siteHeader,
        milestone: "Progress Payment 2 (on completion)",
      });

      const { client: xero, conn } = await getAuthedClient();
      // PP2 follows the quote's bill-to party, same as PP1 did
      // (docs/job-lifecycle-CONTEXT.md D2).
      const billTo = parseBillTo(quote.bill_to_party);
      let builderId: string | null = null;
      const xeroContactId = billTo === "builder"
        ? await (async () => {
            const r = await resolveBuilderContact(supabase, xero, conn.tenant_id, { siteId: siteRow?.id ?? quote.site_id ?? null, builderId: quote.accepted_builder_id ?? null });
            builderId = r.builder.id;
            return r.contactId;
          })()
        : await findOrCreateContact(
        supabase,
        xero,
        conn.tenant_id,
        {
          id: customer.id,
          name: customer.name,
          xero_contact_id: customer.xero_contact_id,
          email: primary?.email ?? null,
          billing_email: customer.billing_email ?? null,
          phone: primary?.phone ?? null,
          abn: customer.abn ?? null,
        },
        siteRow,
      );

      const xeroResult = await createXeroInvoice({
        xero,
        tenantId: conn.tenant_id,
        xeroContactId,
        lineItems,
        reference: quote.ref,
        siteName: siteRow?.name ?? null, // D4: "<site> - <ref>" when billed to another entity
      });

      const gst = Number((xeroResult.total - xeroResult.subTotal).toFixed(2));
      const status =
        xeroResult.status.toLowerCase() === "paid"
          ? "paid"
          : xeroResult.status.toLowerCase() === "voided"
            ? "void"
            : xeroResult.status.toLowerCase() === "draft"
              ? "draft"
              : "authorised";

      const { data: inserted, error: insErr } = await supabase
        .from("invoices")
        .insert({
          invoice_type: "progress_pp2",
          quote_id: quote.id,
          job_id: jobId,
          customer_id: customer.id,
          site_id: siteRow?.id ?? null,
          xero_contact_id: xeroContactId,
          bill_to_name: xeroResult.contactName,
          bill_to_party: billTo,
          site_builder_id: builderId,
          description: header,
          line_items: lineItems,
          subtotal: xeroResult.subTotal,
          gst,
          total: xeroResult.total,
          amount_due: xeroResult.amountDue,
          amount_paid: Math.max(0, xeroResult.total - xeroResult.amountDue),
          status,
          xero_invoice_id: xeroResult.invoiceID,
          xero_invoice_number: xeroResult.invoiceNumber,
          xero_online_url: xeroResult.onlineInvoiceUrl,
          xero_last_synced_at: new Date().toISOString(),
          issued_at: new Date().toISOString(),
          due_date: xeroResult.dueDate,
          auto_created: true,
        })
        .select("id")
        .single();

      if (insErr || !inserted) {
        result.errors.push({
          quoteId: quote.id,
          message: `Created Xero invoice ${xeroResult.invoiceNumber ?? xeroResult.invoiceID} but failed to save locally: ${insErr?.message ?? "unknown"}`,
        });
        continue;
      }

      result.created.push({
        invoiceId: inserted.id,
        xeroInvoiceNumber: xeroResult.invoiceNumber,
        quoteId: quote.id,
      });
    } catch (err: unknown) {
      result.errors.push({
        quoteId: quote.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (result.created.length === 0) await noteSkips(supabase, jobId, result);
  return result;
}
