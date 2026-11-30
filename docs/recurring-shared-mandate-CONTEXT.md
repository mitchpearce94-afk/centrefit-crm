# Shared mandate for multi-club owners — CONTEXT

**Trigger (Mitchell, 30 Nov 2026):** "we are struggling to get mandates signed
from planet fitness (in centrefit) like we did with veyla. Can we set up the
same thing for them? a single mandate (they've already signed bankstown) and
then we invoice that one, pro-rata it for the 25th as well?"

State that morning: Bankstown active on mandate `MD01KYR3G746TJ3XJ4K034RFQTA2`
(bank account held by Bravo Fit Bankstown Pty Ltd, NAB ••93). Armstrong Creek,
Fountain Gate and Tuggeranong created 7 Oct, signup emailed 24 Oct, three
auto-reminders, Mitchell chased personally 5 Nov — still unsigned. Veyla solved
the same problem with ONE mandate per billing account (docs/group-billing-CONTEXT.md).

## Decisions (30 Nov 2026)

- **D1 — One mandate, many plans.** A plan can take a mandate the customer
  already signed for another club. `recurring_plans.gc_mandate_id` was never
  unique; the GC subscription per plan simply points at the shared mandate.
  Mechanically identical to the wizard's "Use existing mandate" path, now
  also available on a plan that is already pending (keeps its chase history).
- **D2 — Everything else stays per site.** Each plan keeps its own Xero
  RepeatingInvoice on the entity-named contact ("Bravofit <Club> Pty Ltd",
  see memory `bravofit-entity-on-invoices`) and its own GC subscription.
  Cancel, edit services, add-service, re-mandate, watchdogs and payout
  matching are untouched. A consolidated "one invoice per group" (what Surabi
  asked Veyla for on 16 Nov) is NOT built here — it would mean a billing-group
  entity with its own RI/subscription and touches ~30 files; do it as its own
  pass if Bravofit asks Centrefit for the same.
- **D3 — The billing day is `first_invoice_date`.** The first regular invoice
  and debit land on it and set the day of month from then on (activatePlan
  already drives both Xero and GC from it). Bravofit = the 25th.
- **D4 — Pro-rata stub for the gap.** `service_start_date` (new) → day before
  `first_invoice_date`, calendar-month pro-rata (`src/lib/recurring/prorata.ts`,
  same rule as Veyla GB9: full month = full price, partial = days/days-in-month).
  Monthly items only; yearly items bill in full on the first regular invoice.
  One-off Xero invoice (AUTHORISED, dated today, due on the billing day,
  `invoices.invoice_type = 'adhoc'`, linked via `recurring_plans.prorata_invoice_id`)
  + one-off GoCardless payment for Xero's exact total, charged on the billing
  day (floored to the mandate's `next_possible_charge_date`), metadata
  `plan_id / kind=prorata / invoice`. Idempotent per plan (`prorata-<planId>`).
- **D4b — "Service started" lives on the plan, not just the attach modal (Mitchell, 30 Nov
  11:20: "can we have a start from date so that if we add it later… it invoices from that
  start date to capture the pro-rata").** `service_start_date` is set in the wizard, editable
  on a pending/draft plan page, and used by EVERY activation path: the attach modal, the
  wizard's existing-mandate branch, and the GoCardless `billing_request.fulfilled` webhook
  (`raiseProRataStubForPlan`). Rule: service start = the day the final (PP2) install
  invoice was sent.
- **D5 — Nothing is emailed by the attach.** The staffer sends the pro-rata
  invoice from the result step (reuses `/api/invoices/[id]/send`, prefilled
  with the site/customer billing email). Xero RIs are AUTHORISED + auto-send
  as every other plan.
- **D6 — Whose account is shown before you commit.** The picker verifies the
  mandate and shows account holder, bank and last 4. Debiting one entity's
  account for another club's services is Bravofit's call — get it in writing
  (email from their accounts team) before attaching.
- **D7 — Payout matching on a shared mandate.** `resolveContact` used to take
  the FIRST plan on a mandate/GC customer. It now prefers the plan whose site
  name leads the payment description (subscription names and the pro-rata
  description both start with the site name).

## As built (30 Nov 2026)
- Migration `20261130100000_recurring_plan_attach_mandate.sql`:
  `recurring_plans.service_start_date`, `mandate_attached_at`,
  `mandate_attached_by`, `prorata_invoice_id`, `prorata_gc_payment_id`.
- `src/lib/recurring/prorata.ts` — pure pro-rata + date helpers (client-safe).
- `src/lib/gocardless/client.ts` — `createPayment()` (one-off payment).
- `src/lib/recurring/attach-mandate.ts` — `attachExistingMandate()`:
  verify mandate → write mandate + dates on the plan → `activatePlan` →
  pro-rata stub (Xero invoice → authorise → CRM row → GC payment) with
  warnings instead of failures once the plan is active.
- `POST /api/recurring-plans/[id]/attach-mandate`.
- `GET /api/gc/mandates?scope=all` — every mandate on an active/paused CRM
  plan with customer + site labels (no GC calls); `POST` now returns
  `account_holder_name`.
- Plan page: **Attach existing mandate** (pending / draft / failed plans with
  no mandate) — pick or paste a mandate, see the account holder, set the
  billing day and the service start, preview the pro-rata, confirm; result
  step offers to email the pro-rata invoice.
- Wizard "Use existing mandate" gained a "show every customer's mandates" toggle.

## Bravofit rollout (30 Nov 2026)
- Maroochydore plan `9e0ef0da` created as DRAFT (same four services as Bankstown,
  first invoice 25 Dec 2026, service start 20 Nov 2026) with ONE GoCardless signup
  labelled **Bravo Fit Services Pty Ltd** (BR `BRQ01M8MZXP0N2PR4Y3DFMWCR9RGN`, alias
  surabi.bista+bravo-fit-services@…, link expires 7 Dec 2026 — re-mint by script, not the
  CRM "Send" button, which emails the generic signup). Email drafted in Mitchell's Outlook
  (d231) for him to send. When Surabi signs: webhook activates Maroochydore + raises its
  pro-rata; then Attach existing mandate on Tuggeranong (from 2 Aug), Armstrong Creek
  (30 Sep), Fountain Gate (12 Oct) with billing day 25 Dec.
- The Veyla Bravofit mandate is Bravo Fit Services, CBA 082-057 ••2872; Bankstown's
  Centrefit mandate is Bravo Fit Bankstown Pty Ltd, NAB ••93 — different accounts.

## Not in scope
- Consolidated group invoice / single debit per group (D2).
- Moving an already-active plan to another billing day (Bankstown stays on
  the 30th unless asked; a move needs a 5-day credit and a replaced RI).
