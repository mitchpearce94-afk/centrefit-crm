# Builder billing, mandate chasing, job progress — CONTEXT (locked 2026-11-05)

Mitchell, 5 Nov 2026: Sue sets up draft recurring plans with the builder entered
as the owner, so the recurring invoices would go to the builder. Keep the owner
on the recurring side, give the builder its own home, and tick a box when an
invoice is the builder's. Separately: a notification for mandates awaiting
signature, and a full go-to-whoa checklist per job so nothing is missed.

## Decisions

**D1 — The builder lives on the site, beside the owner, never as the owner.**
`customer_sites.builder_*` (name, ABN, contact, email, phone, address, Xero
contact, notes). The owner (backing `customers` row + primary contact) stays the
billing account that recurring plans, mandates and Xero repeating invoices key
off. Nothing in the recurring path reads the builder. Site page gets a
**Builder** tab shaped like the Owner card.

**D2 — Bill-to party is chosen per invoice, defaulting from the quote.**
`invoices.bill_to_party` ∈ `owner | builder` (default owner). The quote carries
`quotes.bill_to_party` too, set on the quote page in the Invoices block, so the
automatic PP1 on acceptance and the automatic PP2 on Ready to Invoice follow it
without a human. Manual creation (quote page buttons, job ad-hoc modal) shows a
"Bill the builder" tick box, pre-ticked from the quote, only enabled when the
site has a builder.

**D3 — Builder invoices go to the builder's own Xero contact.** Found or created
by builder name (ABN, email, phone, address from the site's builder fields),
cached on `customer_sites.builder_xero_contact_id`. The site's owner Xero
mapping is never touched by a builder invoice. The Xero reference is
"<site> - <quote ref>" so the builder can see which club it is (existing D4 of
billing-contact-CONTEXT).

**D4 — Mandates awaiting signature get their own notification.**
Type `recurring_plan.awaiting_signature` (Billing, high, bell + email by
default). The daily pending-mandate watchdog fires it instead of the generic
`billing.gap`: one summary per day listing every plan sent but unsigned (days
waiting, auto-reminders used, start date blown) and every draft never sent
(so Sue's drafts don't hide). Home Accountability board gets a "Mandates
awaiting signature" card linking to the pending tab.

**D5 — Job progress is one fixed lifecycle, derived from the data first.**
`src/lib/jobs/progress.ts` defines the steps. Each step is **auto** (state
computed from CRM rows: documents, plans, quotes, invoices, recurring plans,
sign requests, procurement, dates, checklist, work entries, status) or
**manual** (a tick with initials + date). Any step can be marked N/A or ticked
by hand; an auto step that the data later satisfies shows as done regardless.
Manual ticks live in `job_progress_items` (one row per job + step key).

**D6 — Two step sets.** Fitout jobs (is_new_build, or a linked quote/plan) get
the full list: builder plans on file → CFP plan drawn → plan to electrician →
electrician quote in → quote sent → accepted → deposit invoice sent (owner or
builder) → deposit paid → direct debits set up (draft / awaiting signature /
active) → procurement → dates booked → security paperwork signed → SWMS →
NBN (only NBN jobs) → rough-in done → fit-off done → install checklist →
write-up → handover docs → final invoice sent → paid → complete. Service jobs
get the short list: booked → write-up → invoice sent → paid → complete, plus
the install checklist when one is applied.

**D7 — Where it shows.** A **Progress** tab on the job (second tab) with
grouped steps, each with its state, who/when, a one-line detail and an "Open"
link to the place the step is done. The Job tab gets a one-line progress strip
(done/total + next step) that jumps to the tab.

**D8 — No new status machinery.** Progress reads the data; it never changes job
status, invoices or plans. The existing template checklist (install tasks)
stays as-is and becomes one step of the lifecycle.

## Not in scope
- A builder directory shared across sites (D2 of site-first: per-site
  duplication is correct).
- Builder as a party on recurring plans or mandates.
- A jobs-list progress column (ask again if wanted).

## As built
See migration `20261105090000_builder_billing_mandate_notify_job_progress.sql`,
`src/lib/jobs/progress.ts`, `src/app/(dashboard)/jobs/[id]/job-progress.tsx`,
`src/app/(dashboard)/sites/[id]/builder-card.tsx`,
`src/app/api/sites/[id]/builder/route.ts`, `src/app/api/invoices/create`,
`src/app/api/cron/pending-mandate-watchdog`.

## Addendum — tendering to several builders (locked 2026-11-05, afternoon)

Mitchell: "more than one builder for the quote, for the same site — so we
don't have to raise multiple quotes." Replaces D1's single builder.

**D9 — A site has a list of builders.** `site_builders` rows (name, ABN,
contact, email, phone, address, notes, Xero contact). Builder tab on the site
lists them; add as many as tender. The owner is still never a builder.

**D10 — One quote, several builders, one link each.** `quote_builders` joins a
quote to the site builders it was tendered to. Sending to builders mints a
response token per builder; each gets their own email and a PDF addressed to
them, pointing at their own link. The quote itself goes to `sent` once.
Viewed / accepted / declined are tracked per builder on the quote page.

**D11 — First to accept wins and is the billed party.** Accepting through a
builder link sets `quotes.accepted_builder_id` and `bill_to_party = builder`
atomically; the other builders' rows become `lost` and their links say the
tender has closed. PP1 (automatic) and PP2 go to the accepted builder's Xero
contact. A builder declining only closes their own row; the quote is declined
when every builder has declined. Ad-hoc job invoices ticked "Builder" use the
accepted builder, else the site's only builder, else a picker.

**Not in scope:** different prices per builder (that is two quotes), and the
owner receiving a link alongside builders on the same send.

## Addendum — Sue's checklist (5 Nov 2026, 13:26 email "Checklists")

**D12 — The Progress tab carries Sue's process list.** Groups now: Design &
quote · Money (invoice sent/paid, recurring invoices created, mandate sent,
mandate signed) · Stock (all stock ordered, then one row per supplier on the
job's procurement — Complete / Partial / not received — read from the
Procurement tab so nobody opens the site) · Alarm panel (B2B Sentinel,
Solution Link, panel built, GX Soft onboarding, MyAlarm panel + customer +
onboarding, panel tested — hand ticks) · NBN (paperwork back, crew found
cabling/NTD — hand ticks; NBN connected from the NBN steps) · Security
(paperwork sent, signed — from the sign requests; onboarding complete — hand
tick) · Before install · Install · Handover & close. "Partial" is a third
state for supplier rows (Sue's double checkbox).

## Addendum — chronological order, owners, alarm panel checklist (9 Nov 2026)

Mitchell, after the team's meetings on the Progress checklist (spreadsheet
`fitout-progress-order-2026-11-09`):

- **Steps run in the order a job actually runs**, grouped into phases in that
  order: Lead & setup → Design & quote → Deposit → Paperwork & rough-in →
  Billing setup → Stock & NBN → Alarm panel → Fit-off & handover → Close.
  New steps from the sheet: sales receives email / forwards to Sue / site
  requirements discussed (manual, Mark); site + job created, dates entered
  (TBC fine), Design Phase tagged (auto); plans checked (manual); NBN link
  sent (manual); rough-in and fit-off dates confirmed (auto: date set and not
  TBC — replaces "Dates booked" on fitouts); server cabinet built, pallet sent
  (manual). Existing keys kept so hand ticks survive.
- **Responsible staff on every row, changeable.** Spreadsheet default per step
  (`DEFS[].owner`), overridden globally in `progress_step_owners` ("every job
  from now on") or per job in `job_progress_owners` ("this job"). Chip on the
  row; click to change; free text or a staff name. Nothing is hard-wired to a
  person because the person will change.
- **Alarm panel testing is a site checklist** (`site_checklists`, kind
  `alarm-panel-test`, template in `src/lib/site-checklists.ts`, 16 items from
  the sheet), opened from the site's Documentation tab → Checklists, or from
  the job's "Alarm panel tested" row. That row is now auto: complete / partial
  (n of 16) / pending, linking to the checklist. Ticks carry initials + date.

## Addendum — Final Invoice Sent (Mitchell, 4 Dec 2026)

"When we send off the final invoice, create a new job status Final Invoice
Sent. The job is still open and Sue can do all the handovers before she
completes it."

**D13 — Sending the final invoice parks the job, it does not close it.** The
`invoice_sent` rule now goes Ready to Invoice → **Final Invoice Sent** (fires
on authorise and on the CRM email send). The status is `completion` phase but
is NOT hidden from the Active jobs list, and stays on the status board. It
replaces the legacy hidden "Invoice Sent" row (renamed, migration
`20261204080000_final_invoice_sent_status.sql`).

**D14 — Only a human completes the job.** PP2 / final payment in Xero no
longer moves the job (the old `payment_received` rule is gone). Sue moves
Final Invoice Sent → Complete once the Handover & close steps on the
Progress tab are done. Notification `job.final_invoice_sent` (high, on by
default) tells her it is her turn. The write-up gate treats Final Invoice
Sent as already past the gate.

## Addendum — Final Invoice Sent is for progress-billed jobs only (Mitchell, 14 Dec 2026)

"Statuses don't seem to be working as normal since you added final invoice.
That final invoice only needs to apply to jobs that have PP1 or PP2, and
nothing else. Everything else needs to be as it was before. Sue: if a job was
sitting there as Scheduled or any other status and she generated the invoice
and sent it, it would auto send it to Complete — that needs to happen again."

What broke: D13 pointed the `invoice_sent` rule at Final Invoice Sent for
EVERY invoice raised on a Ready-to-Invoice job, so Sue's ad-hoc service
invoices parked there too (CFA05305/05340/05369/05375 hand-moved to Complete
on 14 Dec). Ad-hoc invoices on Assigned / Pending Schedule jobs had always
gone to Awaiting Invoice Payment (CFA05376–05381), and one on an In Progress
job (CFA05306) never moved at all.

**D15 — The invoice decides the transition, in one place**
(`src/lib/invoices/job-transition.server.ts`, used by both the authorise and
the email-send routes):

| Invoice | Job | Transition |
|---|---|---|
| PP1 | progress-billed | `invoice_authorised` → Awaiting Invoice Payment (paid → Pending Schedule, unchanged) |
| PP2, or any other invoice on a job that has a PP1/PP2 | progress-billed | `invoice_sent` → **Final Invoice Sent** (D13/D14 still apply: Sue completes by hand) |
| quote "full" invoice while the job is still pre-work | pay in full before work | `invoice_authorised` → Awaiting Invoice Payment (unchanged) |
| everything else — ad-hoc job invoices, full invoices after the work | not progress-billed | `invoice_sent_complete` → **Complete**, from ANY open status (Scheduled, In Progress, Assigned, Pending Schedule, Ready to Invoice …) |

**D16 — A refused move is written down, not pretended.** The write-up gate
(14 Oct) still refuses Complete with an empty Work Completed log. Both
transition helpers now check the update result; the server one leaves a
system note on the job ("Status stayed at X — … Work Completed is empty")
instead of a false "auto-changed" note.
