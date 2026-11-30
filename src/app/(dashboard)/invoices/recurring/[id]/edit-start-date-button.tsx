"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@/components/ui/toast";
import { brisbaneDateISO } from "@/lib/dates";

/**
 * Edit the customer-chosen first_invoice_date while a plan is still in
 * pending_mandate state. Once the mandate goes active and the Xero
 * RepeatingInvoice is created, the schedule is locked in Xero and changing
 * it client-side would diverge from reality — this control disables itself
 * upstream by only being rendered for pending plans (see page.tsx).
 */
export function EditStartDateButton({
  planId,
  currentDate,
  field = "first_invoice_date",
}: {
  planId: string;
  currentDate: string | null;
  /** Which date this control edits: the billing start, or the day the service actually began. */
  field?: "first_invoice_date" | "service_start_date";
}) {
  const isServiceStart = field === "service_start_date";
  const router = useRouter();
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState(currentDate ?? "");
  const [submitting, setSubmitting] = useState(false);

  const today = brisbaneDateISO();

  async function save() {
    setSubmitting(true);
    try {
      const res = await fetch(`/api/recurring-plans/${planId}/start-date`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isServiceStart ? { serviceStartDate: date || null } : { firstInvoiceDate: date || null }),
      });
      const json = await res.json();
      if (!res.ok) {
        toast(json.error ?? "Failed to update start date", "error");
        setSubmitting(false);
        return;
      }
      toast(
        isServiceStart
          ? (date ? "Service start saved — the gap to the first invoice will be pro-rata'd" : "Service start cleared — no pro-rata")
          : (date ? "Start date updated" : "Start date cleared — will bill from mandate verification"),
      );
      setOpen(false);
      setSubmitting(false);
      router.refresh();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Network error", "error");
      setSubmitting(false);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-[11px] text-primary hover:underline"
      >
        Change
      </button>
      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm rounded-lg border border-border bg-card p-5 shadow-2xl space-y-4">
            <div>
              <h3 className="text-base font-semibold">{isServiceStart ? "When did the service start?" : "Change billing start date"}</h3>
              <p className="text-xs text-muted-foreground mt-1">
                {isServiceStart
                  ? "The day monitoring actually began (usually the final install invoice). If it's before the first billing date, the gap is pro-rata'd onto a one-off invoice when the plan activates."
                  : "The first auto-generated invoice will fire on this date once the customer's mandate is verified. Leave blank to bill immediately on verification."}
              </p>
            </div>
            <input
              type="date"
              value={date}
              min={isServiceStart ? undefined : today}
              onChange={(e) => setDate(e.target.value)}
              className="w-full rounded-md border border-border bg-input px-3 py-2 text-sm focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
            />
            <div className="flex justify-end gap-2 pt-2">
              <button
                onClick={() => setOpen(false)}
                disabled={submitting}
                className="rounded-md border border-border px-3 py-1.5 text-xs hover:bg-accent transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={save}
                disabled={submitting}
                className="rounded-md bg-primary px-3 py-1.5 text-xs font-semibold text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {submitting ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
