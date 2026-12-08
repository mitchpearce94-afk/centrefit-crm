# Cortex CRM API — `/api/cortex/*` + act-as-Mark on every `/api/*`

For Mark's Cortex. **Mitchell, 8 Dec 2026: "make it so he can do whatever the
fuck he wants with it."** So, as of CRM commit after 7139d71 there are no
standing exclusions left on the API side. Three layers, one token:

1. **Purpose-built `/api/cortex/*` routes** (table below) — the convenient
   shapes with the CRM's side effects (job notes, status transitions,
   notifications) baked in.
2. **Act as Mark on ANY `/api/*` route.** The same bearer token on any API
   path (`/api/quotes/send`, `/api/quotes/{id}/duplicate`, `/api/jobs/{id}/…`,
   `/api/invoices/…`, `/api/xero/…`, `/api/sites/{id}/owner` …) skips the
   login/MFA session path and runs the route as Mark (service role, `auth.
   getUser()` = Mark, `staff.id` == auth id so `created_by`/audit trails read
   as him). Same code the browser hits — look in `src/app/api/**` for the
   catalogue and body shapes. Customer-visible actions (send a quote, authorise
   and send an invoice, charge GoCardless) are therefore reachable: Mark's
   Cortex confirms with Mark first, as he said it would.
3. **`POST /api/cortex/db`** — raw table access for anything with no route:
   select / insert / update / upsert / delete / rpc on any public table,
   service role. Update/delete need a `match`; every write is logged to
   `cortex_api_log`.

## Auth
`Authorization: Bearer <token>` — the same token Mark's Cortex already holds as
`CRM_STATS_TOKEN` (server side it is `CORTEX_API_TOKEN`, falling back to
`STATS_READONLY_TOKEN`). Unset → 503, wrong → 401, > 120 calls/min → 429.
Listed in `PUBLIC_PATH_PREFIXES` (`/api/cortex/`), so the token check in each
route is the only gate. Base URL `https://crm.centrefit.com.au`.

## Endpoints

| Method | Path | What |
|---|---|---|
| GET | `/api/cortex/jobs?q=&status=&staff=&from=&to=&limit=&offset=&updated_since=` | Search jobs. `q` matches a job number (`CFA05256`, `5256`), reference, description, customer or site/suburb. `status` = a status name (`Scheduled`, `Pending Schedule`, `Ready to Invoice` …) or `none` for jobs with no status. `from`/`to` (YYYY-MM-DD) keep jobs with a diary entry in that window. `staff` filters by assigned name. `updated_since` = ISO date/time. Newest first, `limit` up to 500, `offset` for paging. |
| GET | `/api/cortex/jobs/CFA05256` | One job (linked `quotes[]` carry `id`, `url`, `sent_to`, `closed_reason`) with its diary (incl. `attendance`), staff (`staff_detail[].external`), **Work Completed** (`work_completed` text, `work_entries[]`, `photo_count`, `materials_count`, `labour_hours`, `time_entries[]`, `last_work_date`), `no_charge_reason`, last 20 updates and notes, and linked quotes (sell total only). |
| POST | `/api/cortex/jobs/CFA05256/status` | Move a job: `{ "status": "Ready to Invoice" \| "Final Invoice Sent" \| "Complete" \| "No Charge" \| "In Progress" \| "Scheduled" \| "Follow Up" \| "On Hold", "reason"?, "note"? }`. The DB write-up gate applies — Ready to Invoice / Complete with an empty Work Completed log returns `409 { code: "WRITEUP_REQUIRED" }`. `No Charge` needs a `reason`. |
| GET | `/api/cortex/suggestions?status=new\|done\|all&staff=` | The CRM lightbulb queue (ref, who, category, text, status, resolution note). Defaults to open. |
| POST | `/api/cortex/jobs` | Create a job. Body below. |
| POST | `/api/cortex/jobs/CFA05256/schedule` | Add a diary entry to an existing job. |
| POST | `/api/cortex/jobs/CFA05256/updates` | Add a job update (the running log on the job page) in Mark's name. |
| GET | `/api/cortex/search?q=` | Customers, sites and staff matching a name — resolve "PF Caboolture" before creating. |
| GET | `/api/cortex/quotes?q=&status=&limit=` | Quotes with `id`, `url` (`/quoting/<id>`), sell totals (ex GST), status + `display_status` (expired), who it was sent to, follow-ups, `closed_reason`, linked job. `status=open` = draft + sent. |
| GET | `/api/cortex/quotes/CF-2026-0116` | One quote in full: `quote` (id, url, customer, primary contact, `sent_to`, dates, `expired`, totals, job + `job_url`), `lines[]` (name, sku, qty, unit/line sell, customer_supplied, auto_added), `extras[]`, `summary`. Ref forms: `CF-2026-0116`, `0116` (this year), or the id. |
| POST | `/api/cortex/quotes/CF-2026-0116/status` | Close without accepting: `{ "status": "declined" \| "lost" \| "superseded" \| "expired", "reason" }`. Reason required → `quotes.closed_reason` + a system note on the job; declined/lost also run the job's `quote_declined` transition. Accepted quotes → `409`. Accepting / sending stay in the CRM. |
| POST | `/api/cortex/quotes/CF-2026-0116/revise` | Clone to a NEW DRAFT on the same job: `{ "customer"?, "client_name"?, "site"?, "supersede_source"?: true, "note"? }`. Same lines, extras, scope and sell prices; re-parented when `customer`/`site` given (name or id). Source becomes `superseded` unless told not to (accepted sources are never touched). Returns `201 { quote: { ref, url … }, source, next }` — Mark edits/sends from the url. |
| POST | `/api/cortex/quotes/CF-2026-0116/followup` | `{ "note", "channel"?: "email" \| "phone" \| "sms" \| "in_person" \| "other" }` — stamps `followup_sent_at` / `followup_count` (the Follow-up tab, Live page and daily stats stop flagging it for 7 days) and writes the note as a job update in Mark's name. Only `sent` quotes; nothing is emailed. |
| GET | `/api/cortex/customers?q=` | Customers with ids, primary contact and their sites — resolve "Workspace 360" (there are several rows) before a PATCH / revise. |
| GET | `/api/cortex/sites?q=&customer_id=` | Sites with ids, address, `invoice_name` and customer. |
| PATCH | `/api/cortex/jobs/CFA05256` | Edit a job: `{ "customer"?, "site"?, "reparent_site"?: false, "update_quotes"?: false, "reference"?, "description"?, "category"?, "business_unit"?, "note"? }`. A job's site must sit under its customer — when only the customer changes, pass `site` or `reparent_site: true` (moves the site, its contacts and history across; the usual answer when a club changed hands) or you get `409 SITE_UNDER_OTHER_CUSTOMER`. `update_quotes: true` re-points the job's draft/sent quotes too. Everything is logged as a system note "via Cortex (Mark)". |
| GET | `/api/stats/daily` | The daily numbers (docs/stats-endpoint.md). |

### POST `/api/cortex/jobs`
```json
{
  "customer": "Planet Fitness",          // optional if the site is unambiguous
  "site": "Caboolture",                  // name, "Customer Site", suburb, or id — required
  "reference": "Front door card reader", // short title (defaults to the first 80 chars of description)
  "description": "Look at the front door card reader — intermittent reads",
  "category": "Access Control Service",  // optional job type (categories.type = job_type)
  "staff": ["Mark"],                     // names/emails; defaults to Mark
  "schedule": { "date": "2026-10-01", "start": "8", "end": "9", "notes": "site visit" },  // optional
  "due_date": "2026-10-03"               // optional
}
```
Creates the job (CFA number auto-generated), assigns the staff, writes one diary
entry per staff member, and sets the status to `Scheduled` (with a schedule),
`Assigned` (staff only) or `Unassigned`. Business unit defaults to `Services`.
Returns `201 { created: true, job }`. Ambiguous customer/site → `409` with
`candidates`; unknown → `404`. Times accept `8`, `8am`, `08:00`, `2pm`.

### POST `/api/cortex/jobs/CFA05256/schedule`
```json
{ "date": "2026-10-01", "end_date": null, "start": "08:00", "end": "09:00", "staff": ["Mark"], "notes": "front door reader" }
```
Adds the entry (never edits or removes existing ones), puts the staff on the job
if they aren't, and moves `Unassigned` / `Assigned` / `Pending Schedule` to
`Scheduled`.

### POST `/api/cortex/jobs/CFA05256/updates`
```json
{ "content": "Spoke to the club manager, reader replaced under warranty." }
```

## Work status report (14 Oct 2026)
The CRM emails the work status report itself: weekdays 16:00 Brisbane from
`/api/cron/work-status-report` — admins get the whole report, everyone else
their own section, per-staff opt-out via the "Work status report (4pm)"
notification preference. Rules the report applies (so Mark's Cortex can mirror
them): a visit counts once its end has passed; diary entries marked
`did_not_attend` / `rescheduled` never count; staff with `is_external` are
never scored (their jobs land on the assigned staff, else the creator); a job
stays listed until written up **and** sent to invoice (`day N` is remembered in
`work_status_report_items`). A job cannot enter Ready to Invoice / Complete
with an empty Work Completed log (DB trigger `jobs_writeup_gate`); "No Charge"
is the close-out for free jobs.

## Quotes (8 Dec 2026)
Mark, 5 Dec 2026 ("I don't want to keep pestering you for small changes"): the
quote endpoints above exist so his Cortex can re-parent a job, close a quote
with a reason, spin a revision and log a chase without Mitchell. Status values
`/status` accepts: `draft`, `sent` ("Mark as Sent", no email), `accepted`,
`declined`, `lost` (no reply, counted as declined in the reports),
`superseded` (replaced by a revision), `expired`. The quoting page files
lost/superseded under Declined and raw `expired` under Expired;
`closed_reason` shows on the quote. A real send = `POST /api/quotes/send` as
Mark (layer 2); line prices = `POST /api/cortex/db` update on
`quote_line_items` (layer 3), or `/quoting/{id}/edit` in the browser.

### `POST /api/cortex/db`
```json
{ "op": "select", "table": "quotes", "columns": "id, ref, status, client_name", "match": { "job_id": "…" },
  "filters": [["in", "status", ["draft", "sent"]], ["gte", "created_at", "2026-11-01"]], "order": "created_at.desc", "limit": 50 }
{ "op": "update", "table": "quote_line_items", "match": { "id": "…" }, "values": { "sell_price": 189.00 } }
{ "op": "insert", "table": "job_updates", "values": { "job_id": "…", "staff_id": "9cc99a5f-a23e-41bb-aa63-578023956f19", "content": "…" } }
{ "op": "delete", "table": "quote_extras", "match": { "id": "…" } }
{ "op": "rpc", "fn": "function_name", "args": { } }
```
`match` is equality per column (array = IN). Filter ops: eq, neq, gt, gte,
lt, lte, like, ilike, is, in, not. Writes return the affected rows.
Mark's staff/auth id is `9cc99a5f-a23e-41bb-aa63-578023956f19`.

### Acting as Mark on other routes (examples)
```
POST /api/quotes/send            body as the Send modal posts it (see src/app/api/quotes/send/route.ts)
POST /api/quotes/{id}/duplicate  → { id, ref }
POST /api/jobs/{id}/assign-staff, /board-schedule, /progress …
GET  /api/xero/contacts?q=        the bill-to picker's search
```
Routes that need a browser-only thing (file upload forms, the vault unlock)
are the exception, not a rule.

## Rails (what is left)
- `/api/cortex/*` reads still shape sell-side fields; cost/margin come through
  `/api/cortex/db` if Mark wants them — the token is his.
- Writes outside the purpose-built routes are logged (`cortex_api_log`);
  purpose-built routes leave job notes "via Cortex (Mark)".
- A request carrying an `x-cortex-actor` header without the bearer is refused
  (401) — the actor stamp is set only by the middleware.
- Writes: inserts (jobs, job_staff, schedule_entries, job_updates, job_notes,
  quotes + their lines/extras on revise) and narrow updates — job status, job
  customer/site/reference/description/categories (PATCH), `customer_sites.
  customer_id` on `reparent_site`, quote status/closed_reason/followup stamps.
  No deletes (the clone rollback on a failed copy is the only one).
- Code: `src/app/api/cortex/**`, `src/lib/cortex-api/*`.
