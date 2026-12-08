import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { checkLowStock } from "@/lib/inventory/low-stock";
import { allocateStock, loadStockItem, returnStock, stampLatestMovementSource } from "@/lib/inventory/allocate";
import { requireScanner } from "../_auth";

/**
 * POST /api/stock/move — the Stock phone app's one write (docs/inventory-CONTEXT.md D10).
 *
 *   { code, direction: "take" | "add", quantity, job_id?, note?, mode?: "extra" | "fulfil" }
 *
 *   take + job     → allocation (lands on the job's next invoice, D9)
 *   take + no job  → adjustment down, a note saying what for is required
 *   add  + job     → return (unwinds un-invoiced allocations first)
 *   add  + no job  → stock received
 *
 * Auth: MFA session or paired device + inventory.scan. Every movement carries
 * the scanner's staff_id and source = 'scan' so the report shows who took what.
 */
export async function POST(req: NextRequest) {
  const g = await requireScanner();
  if ("error" in g) return g.error;
  const { staff } = g;

  let body: { code?: string; direction?: string; quantity?: number; job_id?: string | null; note?: string | null; mode?: "extra" | "fulfil" };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const code = (body.code ?? "").trim();
  if (!code) return NextResponse.json({ error: "Which bin?" }, { status: 400 });
  const direction = body.direction === "take" || body.direction === "add" ? body.direction : null;
  if (!direction) return NextResponse.json({ error: "direction must be take or add" }, { status: 400 });
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return NextResponse.json({ error: "How many?" }, { status: 400 });
  const jobId = body.job_id ? String(body.job_id).trim() : null;
  if (jobId && !/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "Bad job id" }, { status: 400 });
  const note = body.note?.trim() || null;
  const mode = body.mode === "fulfil" || body.mode === "extra" ? body.mode : null;

  const svc = createServiceRoleClient();
  const item = await loadStockItem(svc, { bin_code: code });
  if (!item) return NextResponse.json({ error: `No bin "${code}" in inventory` }, { status: 404 });
  const label = item.product?.sku || item.product?.name || "stock";
  const actor = { id: staff.id, display_name: staff.display_name };

  if (direction === "take" && jobId) {
    const r = await allocateStock(svc, item, { jobId, quantity, note, mode, actor, source: "scan" });
    if (!r.ok) {
      if (r.status === 409) return NextResponse.json({ error: "already_quoted", existing: r.existing, jobNumber: r.jobNumber }, { status: 409 });
      return NextResponse.json({ error: r.error }, { status: r.status });
    }
    await checkLowStock([item.product_id]);
    return NextResponse.json({
      ok: true,
      qty_on_hand: r.qty_on_hand,
      message: r.fulfilled
        ? `${label} → ${r.job_number}: quoted part taken from stock. ${r.qty_on_hand} left in the bin.`
        : `${quantity} × ${label} → ${r.job_number}. On its next invoice. ${r.qty_on_hand} left in the bin.`,
    });
  }

  if (direction === "add" && jobId) {
    const r = await returnStock(svc, item, { jobId, quantity, note, actor, source: "scan" });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    await checkLowStock([item.product_id]);
    return NextResponse.json({
      ok: true,
      qty_on_hand: r.qty_on_hand,
      message: `${quantity} × ${label} back from ${r.job_number}${r.reversed > 0 ? ` (${r.reversed} taken off the invoice)` : ""}. ${r.qty_on_hand} in the bin.`,
    });
  }

  // No job.
  if (direction === "take") {
    if (!note) return NextResponse.json({ error: "No job picked — say what it's for in the note" }, { status: 400 });
    if (quantity > item.qty_on_hand) {
      return NextResponse.json({ error: `Only ${item.qty_on_hand} in the bin — do a stock take if the shelf says otherwise` }, { status: 400 });
    }
  }
  const delta = direction === "take" ? -quantity : quantity;
  const reason = direction === "take" ? "adjustment" : "receive";
  const { error } = await svc.rpc("inventory_apply_movement", {
    p_product_id: item.product_id,
    p_delta: delta,
    p_reason: reason,
    p_ref_type: null,
    p_ref_id: null,
    p_job_id: null,
    p_staff_id: staff.id,
    p_note: direction === "take" ? `Scanned out, no job — ${note}` : `Scanned in${note ? ` — ${note}` : ""}`,
  });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await stampLatestMovementSource(svc, item.id, staff.id, "scan");
  const after = item.qty_on_hand + delta;
  await checkLowStock([item.product_id]);
  return NextResponse.json({
    ok: true,
    qty_on_hand: after,
    message: direction === "take" ? `${quantity} × ${label} out (no job). ${after} left in the bin.` : `${quantity} × ${label} added. ${after} in the bin.`,
  });
}
