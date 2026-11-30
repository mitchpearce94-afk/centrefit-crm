-- Attach an existing GoCardless mandate to a pending plan + pro-rata stub
-- (docs/recurring-shared-mandate-CONTEXT.md, 2026-11-30). Applied to prod via MCP.
--
-- Multi-club owners (Bravofit / Planet Fitness) sign ONE mandate and every
-- club's plan collects against it. The plan keeps its own Xero RepeatingInvoice
-- (entity-named contact) and its own GC subscription; what changes is where the
-- mandate came from and the one-off pro-rata invoice that covers service start
-- → the first regular billing day.

alter table public.recurring_plans
  add column if not exists service_start_date date,
  add column if not exists mandate_attached_at timestamptz,
  add column if not exists mandate_attached_by uuid references public.staff(id) on delete set null,
  add column if not exists prorata_invoice_id uuid references public.invoices(id) on delete set null,
  add column if not exists prorata_gc_payment_id text;

comment on column public.recurring_plans.service_start_date is 'Day the recurring service actually started; pro-rata stub runs from here to the day before first_invoice_date.';
comment on column public.recurring_plans.mandate_attached_at is 'Set when staff attached an existing GC mandate instead of the customer signing a new one.';
comment on column public.recurring_plans.prorata_invoice_id is 'One-off Xero invoice (invoices row) covering service_start_date → first_invoice_date − 1.';
comment on column public.recurring_plans.prorata_gc_payment_id is 'GoCardless one-off payment (PM…) collecting the pro-rata invoice on the first billing day.';
