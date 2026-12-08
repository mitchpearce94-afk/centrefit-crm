import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { currentUserHasPermission } from "@/lib/auth/permissions";
import { checkLowStock } from "@/lib/inventory/low-stock";
import { allocateStock, loadStockItem } from "@/lib/inventory/allocate";

/**
 * POST /api/inventory/[id]/allocate — take stock off the shelf for a job
 * (Mitchell 2026-10-15: Sue allocates, the invoice picks it up, techs never
 * have to remember).
 *
 *   { job_id, quantity, note?, mode?: "extra" | "fulfil" }
 *
 * Logic lives in lib/inventory/allocate.ts (shared with the Stock phone app).
 * Without a mode we answer 409 + the existing quoted row so the UI can ask;
 * mode "fulfil" marks that row in_stock from stock (not billed again), mode
 * "extra" adds a new billable row regardless.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!(await currentUserHasPermission("inventory.manage"))) {
    return NextResponse.json({ error: "You don't have permission to manage inventory" }, { status: 403 });
  }

  let body: { job_id?: string; quantity?: number; note?: string | null; mode?: "extra" | "fulfil" };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const jobId = (body.job_id ?? "").trim();
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "Pick a job" }, { status: 400 });
  const quantity = Number(body.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return NextResponse.json({ error: "Quantity must be more than 0" }, { status: 400 });
  const mode = body.mode === "fulfil" || body.mode === "extra" ? body.mode : null;

  const svc = createServiceRoleClient();
  const item = await loadStockItem(svc, { id });
  if (!item) return NextResponse.json({ error: "Stock item not found" }, { status: 404 });

  const result = await allocateStock(svc, item, { jobId, quantity, note: body.note, mode, actor: { id: user.id }, source: "web" });
  if (!result.ok) {
    if (result.status === 409) {
      return NextResponse.json({ error: "already_quoted", existing: result.existing, jobNumber: result.jobNumber }, { status: 409 });
    }
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  const { data: staffRow } = await svc.from("staff").select("display_name").eq("id", user.id).maybeSingle();
  await checkLowStock([item.product_id]);
  return NextResponse.json({
    ok: true,
    qty_on_hand: result.qty_on_hand,
    job_number: result.job_number,
    fulfilled: result.fulfilled,
    allocated_by: staffRow?.display_name ?? null,
  });
}
