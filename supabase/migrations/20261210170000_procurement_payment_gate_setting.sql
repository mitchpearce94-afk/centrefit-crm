-- 10 Dec 2026 (Mitchell: "open up procurement so we can order without invoice
-- payment"). The procurement payment gate (lib/procurement/payment-gate.ts,
-- 2026-07-09: no entry while > $1,000 owing; procurement board: progress jobs
-- wait for PP1) becomes a company-wide switch instead of a per-job waiver.
-- OFF = any accepted job can enter procurement and order stock before the
-- customer pays. Mitchell flips it on the Procurement board (owner only);
-- the per-job waiver stays for when the gate is back on.
ALTER TABLE public.billing_settings
  ADD COLUMN IF NOT EXISTS procurement_payment_gate            boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS procurement_payment_gate_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS procurement_payment_gate_changed_by uuid REFERENCES public.staff(id),
  ADD COLUMN IF NOT EXISTS procurement_payment_gate_note       text;

COMMENT ON COLUMN public.billing_settings.procurement_payment_gate IS
  'true = jobs enter procurement only once paid (>$1,000 owing blocks; progress jobs wait for PP1). false = order before payment, company-wide. Mitchell only.';

-- Opened on Mitchell's instruction, 10 Dec 2026.
UPDATE public.billing_settings
   SET procurement_payment_gate = false,
       procurement_payment_gate_changed_at = now(),
       procurement_payment_gate_note = 'Opened 10 Dec 2026 — Mitchell: order without waiting for invoice payment';
