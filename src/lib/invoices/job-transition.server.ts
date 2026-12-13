import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTO_TRANSITION_RULES } from "@/lib/job-status-transitions";
import { autoTransitionJobStatusServer } from "@/lib/job-status-transitions.server";

/**
 * Which job transition an invoice drives when it is authorised / emailed.
 * One place for the rule so the authorise route and the send route agree
 * (Mitchell, 14 Dec 2026 — "final invoice only needs to apply to jobs that
 * have PP1 or PP2, everything else as it was before: generate + send →
 * Complete").
 *
 *   progress-billed job (any PP1 / PP2 on it)
 *     PP1                     → invoice_authorised  (pre-work → Awaiting Invoice Payment)
 *     PP2 / anything else     → invoice_sent        (→ Final Invoice Sent, Sue completes by hand)
 *   quote "full" invoice, job still pre-work (pay in full before work)
 *                             → invoice_authorised  (→ Awaiting Invoice Payment, paid → Pending Schedule)
 *   everything else (ad-hoc, full after the work)
 *                             → invoice_sent_complete (→ Complete, from any open status)
 */
export type InvoiceForTransition = {
  id: string;
  job_id: string | null;
  invoice_type: string | null;
  quote_id?: string | null;
};

export async function pickInvoiceTransition(
  supabase: SupabaseClient,
  invoice: InvoiceForTransition,
): Promise<"invoice_authorised" | "invoice_sent" | "invoice_sent_complete" | null> {
  if (!invoice.job_id) return null;
  const type = invoice.invoice_type ?? "adhoc";

  let progressBilled = type === "progress_pp1" || type === "progress_pp2";
  if (!progressBilled) {
    const { count } = await supabase
      .from("invoices")
      .select("id", { count: "exact", head: true })
      .eq("job_id", invoice.job_id)
      .in("invoice_type", ["progress_pp1", "progress_pp2"])
      .neq("status", "void");
    progressBilled = (count ?? 0) > 0;
  }
  if (progressBilled) {
    return type === "progress_pp1" ? "invoice_authorised" : "invoice_sent";
  }

  if (type === "full" && invoice.quote_id) {
    const { data: jobRow } = await supabase
      .from("jobs")
      .select("status:statuses(name)")
      .eq("id", invoice.job_id)
      .single();
    const statusField = jobRow?.status as { name: string } | { name: string }[] | null | undefined;
    const statusName = Array.isArray(statusField) ? statusField[0]?.name : statusField?.name;
    if (statusName && AUTO_TRANSITION_RULES.invoice_authorised.from.includes(statusName)) {
      return "invoice_authorised";
    }
  }

  return "invoice_sent_complete";
}

/** Pick and fire the transition. Never throws — callers log and move on. */
export async function transitionJobForInvoice(
  supabase: SupabaseClient,
  invoice: InvoiceForTransition,
  source: "authorise" | "send",
): Promise<string | null> {
  if (!invoice.job_id) return null;
  try {
    const action = await pickInvoiceTransition(supabase, invoice);
    if (!action) return null;
    return await autoTransitionJobStatusServer(invoice.job_id, action, supabase);
  } catch (err) {
    console.error(`[invoice.${source}] auto-transition failed for job ${invoice.job_id}:`, err);
    return null;
  }
}
