# Inventory — CONTEXT

Locked 2026-09-08 (Mitchell's brief, decisions taken by Cortex while he was in transit — flagged in the session recap; change any of them and the build follows).

## Brief (Mitchell)

> Allow us to add our own products to the inventory, and when something is marked in stock from procurement, removes it from the live inventory tracking. And then once it gets to a certain number (selectable in the setting on the stock) a QTY in which it notifies someone (add a notification alert) for reorder.

## Decisions

**D1 — One catalogue, not two.** Inventory tracks rows of `quote_products`. No parallel "parts" catalogue (the dead `public.parts` table from the Tradify import stays unused). A stock item = a `quote_products` row you have chosen to track.

**D2 — Tracking is opt-in per product.** `inventory_items` has one row per tracked product (`product_id` unique). Untracked products are unaffected everywhere. Adding a product to inventory = "start tracking" with an opening balance.

**D3 — Stock moves through an append-only ledger.** `inventory_movements` records every change (delta, qty after, reason, who, which job/procurement row). `inventory_items.qty_on_hand` is the running balance maintained by `inventory_apply_movement()`. Never UPDATE qty_on_hand directly.

**D4 — Procurement "In Stock" is the decrement.** A DB trigger on `job_procurement_items` calls the movement function:
- row enters `in_stock` → `−quantity` (`job_allocation`)
- row leaves `in_stock` for anything other than `received` (undo → pending/order) → `+quantity` (`job_release`)
- quantity edited while `in_stock` → the difference
- `in_stock` → `received` is the natural completion: **no** movement (the stock was already consumed)
- `in_stock` row deleted → `+quantity`
Untracked products are a no-op. The trigger is the single source of truth so every code path (PATCH, split, undo, delete) is covered without app code.

**D5 — Receipts do NOT add stock automatically.** Ordered items are for a job, not the shelf. Stock comes in via the Inventory page ("Received stock", "Stock take", "Returned from job", "Adjustment"). Revisit if Mitchell wants a "receive to stock" path from POs.

**D6 — Reorder point per item, alert once per low episode.** `reorder_point` (nullable = no alert) and optional `reorder_qty` live on the item. When `qty_on_hand <= reorder_point` a `inventory.low_stock` notification (bell + email) goes to **admins**, plus an optional nominated `alert_staff_id` on the item. `low_stock_alerted_at` stops repeats; it clears automatically when stock rises back above the point, so the next dip alerts again. Fired immediately from the routes that move stock, and swept daily by `/api/cron/inventory-low-stock` (7am Brisbane, weekdays) as a safety net.

**D7 — Permissions.** New flags `inventory.view` and `inventory.manage`. Defaults: admin + project_manager both; finance_manager and field_staff view only. Page gate in `inventory/layout.tsx`; mutation routes check `inventory.manage`; writes run on the service role after that check (same pattern as notifications).

**D8 — Xero stays untracked.** Xero Items remain `isTrackedAsInventory: false`. This module is operational stock control, not accounting inventory. Flipping Xero changes COGS posting and is a separate finance decision.

## Not in scope (yet)
- Multiple bins per product (one bin code + one `location` text per item — D10).
- Receive-to-stock from Xero POs (D5).
- Stock valuation reports (cost × on hand) — trivial to add later from the ledger.

## Where things live
- Migration: `inventory_module` (applied via Supabase MCP, 2026-09-08).
- Ledger + trigger: `inventory_apply_movement()`, `inventory_on_procurement_change()`.
- Alerting: `src/lib/inventory/low-stock.ts` (`checkLowStock`).
- Routes: `src/app/api/inventory/*`, cron `src/app/api/cron/inventory-low-stock`.
- UI: `src/app/(dashboard)/inventory/*` (sidebar + mobile nav entries gated on the flags).
- Procurement: `/api/procurement-items/[id]` PATCH returns the new on-hand so the "In Stock" click toasts "N left on hand".

**D9 — Allocate from Inventory, bill on the next invoice (Mitchell, 2026-10-15).** Inventory → *Allocate* (needs `inventory.manage`) picks an open job + quantity and inserts a `job_procurement_items` row as `in_stock` with `allocated_from_stock = true` and `allocated_by`, so D4's trigger is still the only decrement path; the route then stamps the actor and "Allocated to CFA… from Inventory" on the ledger row. The job's invoice builder adds every un-invoiced allocation (`allocated_from_stock and invoiced_at is null`, status in_stock/received) as a material line at the product's sell price (folds into "Parts Used"), and `/api/procurement-items/mark-invoiced` sets `invoiced_at` + `invoice_id` on submit. Double-billing guard: if the job's quote already has that product pending/on order, the API answers 409 and the modal offers *fulfil the quoted line from stock* (row → in_stock, `invoiced_at` set, not billed again) or *add as an extra* (billed). Why: techs forget to log parts, stock left the cupboard unrecorded, invoices missed parts — Sue owns the moment stock leaves.

**D10 — Bin QR codes + the Stock phone app (Sue's email, Sat 5 Dec 2026; built by Cortex 8 Dec, decisions Cortex's — flagged to Mitchell).** Sue: "each bin has a QR code linking back to inventory in the CRM… scan, choose add or subtract, number, what job it was taken for or returned from, send… sits on your phone or iPad… creates a report of who removed it… captured at time of invoicing… notify at the re-order count."
- **Bin code per item.** `inventory_items.bin_code` (unique, case-insensitive; default `B-001`, `B-002`… from `inventory_bin_code_seq`; editable in Stock settings). The QR encodes `https://crm.centrefit.com.au/stock/<bin code>` so the phone's own camera app works too. Labels: `/api/inventory/labels?ids=…&layout=sheet|single` (Avery L7165 8-up A4, or one 100 × 70 mm per page for a label printer) — "Print labels" + per-row "Label" on the Inventory page.
- **The app = `/stock`** (own manifest/icon, installs as "Stock"). Viewfinder decodes on-device (BarcodeDetector, else jsQR) → `/stock/<code>` → **Take out / Put back → how many → which job (today's jobs first, then search, or "no job") → Send**. Auth mirrors Receipts: MFA session OR paired-device cookie (`stock_devices`, `cf-stock-device`, generic `lib/auth/paired-device.ts`; Receipts' own module untouched). `/stock`, `/api/stock/move`, `/api/stock/lookup` are public paths in the middleware with auth inside; `/api/stock/pair` needs a real session.
- **New permission `inventory.scan`** (admin, project_manager, field_staff by default; finance no). Techs can move stock from the phone without `inventory.manage`.
- **What a scan does** (`/api/stock/move`, logic shared with the Allocate modal in `lib/inventory/allocate.ts`):
  - take + job → the D9 allocation (job_procurement_items in_stock, `allocated_from_stock`) → trigger decrements → **bills on the job's next invoice**. Quote already has the part → the same fulfil / extra question as the web modal.
  - put back + job → **unwinds un-invoiced allocations for that job + product first** (row qty reduced or deleted → trigger books `job_release`, so the invoice never bills it); any remainder is a `return` movement against the job.
  - take + no job → `adjustment` down, note required ("what for"). Put back + no job → `receive`.
  - Every movement carries the scanner's `staff_id` and `source = 'scan'` (new column; web page stamps `'web'`, trigger rows stay null = procurement).
- **Report.** Inventory → "Movements report": who / type / source / date / text filters over the loaded ledger, totals in and out, and **Export CSV** (`/api/inventory/movements/export`, same filters, full ledger). Reorder alerts are D6 unchanged — scans call `checkLowStock` like every other path.
- Sue's "it does not receive the item into a job": correct — a take lands on the job as **In Stock** (allocated from stock), never as a received purchase, and it is what the invoice builder picks up.
