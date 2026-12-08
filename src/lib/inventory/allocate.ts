import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Stock leaving for / coming back from a job — shared by the Inventory page
 * (Allocate modal) and the Stock phone app (docs/inventory-CONTEXT.md D9/D10).
 *
 * Allocation inserts a job_procurement_items row as in_stock flagged
 * allocated_from_stock, so the D4 trigger does the decrement (one ledger path
 * for every way stock leaves) and the job's invoice builder bills it until
 * invoiced_at is set. A return reverses the newest un-invoiced allocation for
 * that job + product first (trigger books job_release, nothing gets billed);
 * anything beyond that is a plain `return` movement.
 */

export interface StockActor {
  id: string;
  display_name?: string | null;
}

export interface StockItemRef {
  id: string;
  product_id: string;
  qty_on_hand: number;
  product: { id: string; name: string | null; sku: string | null; supplier_id: string | null } | null;
}

export type AllocateResult =
  | { ok: true; qty_on_hand: number; job_number: string | null; fulfilled: boolean; row_id: string }
  | { ok: false; status: 400 | 404; error: string }
  | { ok: false; status: 409; error: "already_quoted"; existing: { id: string; quantity: number; status: string }; jobNumber: string | null };

export async function loadStockItem(svc: SupabaseClient, by: { id?: string; bin_code?: string }): Promise<StockItemRef | null> {
  let q = svc
    .from("inventory_items")
    .select("id, product_id, qty_on_hand, product:quote_products(id, name, sku, supplier_id)");
  if (by.id) q = q.eq("id", by.id);
  else if (by.bin_code) q = q.ilike("bin_code", by.bin_code.trim());
  else return null;
  const { data } = await q.maybeSingle();
  if (!data) return null;
  const product = (Array.isArray(data.product) ? data.product[0] : data.product) as StockItemRef["product"];
  return { id: data.id as string, product_id: data.product_id as string, qty_on_hand: Number(data.qty_on_hand), product };
}

export async function allocateStock(
  svc: SupabaseClient,
  item: StockItemRef,
  opts: { jobId: string; quantity: number; note?: string | null; mode: "extra" | "fulfil" | null; actor: StockActor; source: "web" | "scan" },
): Promise<AllocateResult> {
  const { jobId, quantity, mode, actor } = opts;
  const { data: job } = await svc.from("jobs").select("id, number").eq("id", jobId).maybeSingle();
  if (!job) return { ok: false, status: 404, error: "Job not found" };

  const onHand = item.qty_on_hand;
  if (quantity > onHand) {
    return { ok: false, status: 400, error: `Only ${onHand} on hand — do a stock take first if the shelf says otherwise` };
  }

  // Quoted part already on this job and still to be sourced?
  const { data: quoted } = await svc
    .from("job_procurement_items")
    .select("id, quantity, status")
    .eq("job_id", jobId)
    .eq("product_id", item.product_id)
    .not("quote_line_item_id", "is", null)
    .in("status", ["pending", "order"])
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();

  if (quoted && mode === null) {
    return {
      ok: false,
      status: 409,
      error: "already_quoted",
      existing: { id: quoted.id, quantity: Number(quoted.quantity), status: quoted.status },
      jobNumber: job.number,
    };
  }

  const note = opts.note?.trim() || null;
  let rowId: string;
  let fulfilled = false;

  if (quoted && mode === "fulfil") {
    if (Number(quoted.quantity) > onHand) {
      return { ok: false, status: 400, error: `The quote needs ${Number(quoted.quantity)} but only ${onHand} are on hand` };
    }
    const { error: updErr } = await svc
      .from("job_procurement_items")
      .update({
        status: "in_stock",
        allocated_from_stock: true,
        allocated_by: actor.id,
        invoiced_at: new Date().toISOString(), // the quote billed it already
        updated_at: new Date().toISOString(),
      })
      .eq("id", quoted.id);
    if (updErr) return { ok: false, status: 400, error: updErr.message };
    rowId = quoted.id;
    fulfilled = true;
  } else {
    const { data: inserted, error: insErr } = await svc
      .from("job_procurement_items")
      .insert({
        job_id: jobId,
        quote_line_item_id: null,
        product_id: item.product_id,
        product_name: item.product?.name ?? "Part",
        sku: item.product?.sku ?? null,
        default_supplier_id: item.product?.supplier_id ?? null,
        actual_supplier_id: item.product?.supplier_id ?? null,
        quantity,
        status: "in_stock",
        allocated_from_stock: true,
        allocated_by: actor.id,
      })
      .select("id")
      .single();
    if (insErr || !inserted) return { ok: false, status: 400, error: insErr?.message ?? "Could not allocate" };
    rowId = inserted.id;
  }

  // The trigger ran on the service role, so the ledger row has no actor and a
  // generic note — stamp who did it, where from, and what actually happened.
  await svc
    .from("inventory_movements")
    .update({
      staff_id: actor.id,
      source: opts.source,
      note: `${opts.source === "scan" ? "Scanned out" : "Allocated"} to ${job.number ?? "job"}${fulfilled ? " (fulfils quoted part)" : ""}${note ? ` — ${note}` : ""}`,
    })
    .eq("ref_type", "job_procurement_item")
    .eq("ref_id", rowId)
    .is("staff_id", null);

  const { data: after } = await svc.from("inventory_items").select("qty_on_hand").eq("id", item.id).maybeSingle();
  return { ok: true, qty_on_hand: Number(after?.qty_on_hand ?? onHand - quantity), job_number: job.number, fulfilled, row_id: rowId };
}

export type ReturnResult =
  | { ok: true; qty_on_hand: number; job_number: string | null; reversed: number; returned: number }
  | { ok: false; status: 400 | 404; error: string };

/**
 * Stock coming back from a job. Un-invoiced allocations for that job + product
 * are unwound newest-first (row quantity reduced or row deleted → the trigger
 * books job_release and the invoice builder never sees it). Whatever is left
 * over is booked as a plain `return` against the job.
 */
export async function returnStock(
  svc: SupabaseClient,
  item: StockItemRef,
  opts: { jobId: string; quantity: number; note?: string | null; actor: StockActor; source: "web" | "scan" },
): Promise<ReturnResult> {
  const { jobId, quantity, actor } = opts;
  const { data: job } = await svc.from("jobs").select("id, number").eq("id", jobId).maybeSingle();
  if (!job) return { ok: false, status: 404, error: "Job not found" };
  const note = opts.note?.trim() || null;

  const { data: rows } = await svc
    .from("job_procurement_items")
    .select("id, quantity")
    .eq("job_id", jobId)
    .eq("product_id", item.product_id)
    .eq("allocated_from_stock", true)
    .eq("status", "in_stock")
    .is("invoiced_at", null)
    .order("created_at", { ascending: false });

  let remaining = quantity;
  let reversed = 0;
  for (const row of rows ?? []) {
    if (remaining <= 0) break;
    const rowQty = Number(row.quantity);
    const take = Math.min(rowQty, remaining);
    if (take === rowQty) {
      const { error } = await svc.from("job_procurement_items").delete().eq("id", row.id);
      if (error) return { ok: false, status: 400, error: error.message };
    } else {
      const { error } = await svc
        .from("job_procurement_items")
        .update({ quantity: rowQty - take, updated_at: new Date().toISOString() })
        .eq("id", row.id);
      if (error) return { ok: false, status: 400, error: error.message };
    }
    // Stamp the release the trigger just booked (a delete books job_release;
    // a quantity edit books the difference as job_allocation with a +delta).
    // The original allocation row for this ref already carries its actor, so
    // the staff_id-null filter picks out only the new row.
    await svc
      .from("inventory_movements")
      .update({
        staff_id: actor.id,
        source: opts.source,
        note: `Returned from ${job.number ?? "job"}${note ? ` — ${note}` : ""}`,
      })
      .eq("ref_type", "job_procurement_item")
      .eq("ref_id", row.id)
      .is("staff_id", null);
    remaining -= take;
    reversed += take;
  }

  let returned = 0;
  if (remaining > 0) {
    const { error } = await svc.rpc("inventory_apply_movement", {
      p_product_id: item.product_id,
      p_delta: remaining,
      p_reason: "return",
      p_ref_type: null,
      p_ref_id: null,
      p_job_id: jobId,
      p_staff_id: actor.id,
      p_note: `Returned from ${job.number ?? "job"}${note ? ` — ${note}` : ""}`,
    });
    if (error) return { ok: false, status: 400, error: error.message };
    await stampLatestMovementSource(svc, item.id, actor.id, opts.source);
    returned = remaining;
  }

  const { data: after } = await svc.from("inventory_items").select("qty_on_hand").eq("id", item.id).maybeSingle();
  return { ok: true, qty_on_hand: Number(after?.qty_on_hand ?? item.qty_on_hand + quantity), job_number: job.number, reversed, returned };
}

/** inventory_apply_movement() has no source parameter — tag the row it just wrote. */
export async function stampLatestMovementSource(svc: SupabaseClient, itemId: string, staffId: string, source: "web" | "scan") {
  const { data } = await svc
    .from("inventory_movements")
    .select("id")
    .eq("inventory_item_id", itemId)
    .eq("staff_id", staffId)
    .is("source", null)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (data) await svc.from("inventory_movements").update({ source }).eq("id", data.id);
}
