import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Payment gate for procurement entry (Mitchell, 2026-07-09).
 *
 * A job only enters procurement once the customer has paid — Beaumont Hills
 * (CFA05107) went all the way to Xero POs with an unpaid $8,122 invoice.
 * Small balances don't block: the gate trips when more than $1,000 of
 * non-void invoice value is still owing on the job. Jobs already in
 * procurement before this shipped are grandfathered (the gate only guards
 * ENTRY into procurement, not existing lists).
 *
 * Waiver (2026-10-20): Mitchell can waive the gate on a single job
 * (jobs.procurement_gate_waived_at, set via
 * POST /api/jobs/[id]/procurement/waive-gate). A waived job passes
 * regardless of what's owing — e.g. PF Bundaberg paying PP1 next week but
 * the stock has to ship now.
 *
 * Company-wide switch (2026-12-10): billing_settings.procurement_payment_gate.
 * Mitchell: "open up procurement so we can order without invoice payment" —
 * with the switch OFF nothing is held for payment anywhere (entry gate here,
 * PP1 hold on the procurement board). Owner-only toggle on the board
 * (POST /api/procurement/payment-gate). Default in the schema is ON so a
 * fresh database stays guarded.
 */
export const PROCUREMENT_UNPAID_LIMIT = 1000;

export interface ProcurementGateSetting {
  enabled: boolean;
  changedAt: string | null;
  changedBy: string | null;
  note: string | null;
}

/**
 * The company-wide gate switch. Fails CLOSED (gate on) when the row can't be
 * read — this is a money guard.
 */
export async function procurementGateSetting(supabase: SupabaseClient): Promise<ProcurementGateSetting> {
  const { data, error } = await supabase
    .from("billing_settings")
    .select(
      "procurement_payment_gate, procurement_payment_gate_changed_at, procurement_payment_gate_note, changed_by:staff!billing_settings_procurement_payment_gate_changed_by_fkey(display_name)",
    )
    .maybeSingle();
  if (error || !data) return { enabled: true, changedAt: null, changedBy: null, note: null };
  const row = data as unknown as {
    procurement_payment_gate: boolean | null;
    procurement_payment_gate_changed_at: string | null;
    procurement_payment_gate_note: string | null;
    changed_by: { display_name: string | null } | null;
  };
  return {
    enabled: row.procurement_payment_gate !== false,
    changedAt: row.procurement_payment_gate_changed_at,
    changedBy: row.changed_by?.display_name ?? null,
    note: row.procurement_payment_gate_note,
  };
}

/**
 * Returns a human-readable block reason, or null when the job may enter
 * procurement. Fails CLOSED on a read error — this is a money guard.
 */
export async function procurementPaymentBlock(
  supabase: SupabaseClient,
  jobId: string,
): Promise<string | null> {
  const setting = await procurementGateSetting(supabase);
  if (!setting.enabled) return null;

  const { data: job, error: jobErr } = await supabase
    .from("jobs")
    .select("procurement_gate_waived_at")
    .eq("id", jobId)
    .maybeSingle();
  if (jobErr) {
    return `Couldn't verify this job's procurement waiver (${jobErr.message}) — try again.`;
  }
  if (job?.procurement_gate_waived_at) return null;

  const { data, error } = await supabase
    .from("invoices")
    .select("xero_invoice_number, amount_due")
    .eq("job_id", jobId)
    .neq("status", "void");
  if (error) {
    return `Couldn't verify invoice payment for this job (${error.message}) — try again.`;
  }

  const owing = (data ?? []).reduce((s, r) => s + Number(r.amount_due ?? 0), 0);
  if (owing <= PROCUREMENT_UNPAID_LIMIT) return null;

  const unpaidNumbers = (data ?? [])
    .filter((r) => Number(r.amount_due ?? 0) > 0)
    .map((r) => r.xero_invoice_number)
    .filter(Boolean)
    .join(", ");
  return `This job has $${owing.toFixed(2)} in unpaid invoices${
    unpaidNumbers ? ` (${unpaidNumbers})` : ""
  }. Stock can only be ordered once the customer has paid — or Mitchell waives the gate on the job's Procurement tab.`;
}
