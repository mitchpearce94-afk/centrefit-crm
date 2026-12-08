import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { requireScanner } from "../_auth";

/**
 * GET /api/stock/lookup?q= — find a bin by code, SKU or product name when the
 * camera can't read the label (public path in the middleware; auth inside).
 * Inventory is small (tens of bins), so filter in memory rather than fight
 * PostgREST's embedded-resource OR syntax.
 */
export async function GET(req: NextRequest) {
  const g = await requireScanner();
  if ("error" in g) return g.error;
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim().toLowerCase();
  if (q.length < 2) return NextResponse.json({ items: [] });

  const svc = createServiceRoleClient();
  const { data } = await svc
    .from("inventory_items")
    .select("id, bin_code, qty_on_hand, location, product:quote_products(name, sku)")
    .order("bin_code");

  const items = (data ?? [])
    .map((r) => {
      const p = (Array.isArray(r.product) ? r.product[0] : r.product) as { name: string; sku: string | null } | null;
      return { bin_code: r.bin_code as string, qty_on_hand: Number(r.qty_on_hand), location: r.location as string | null, name: p?.name ?? "", sku: p?.sku ?? null };
    })
    .filter((it) => [it.bin_code, it.sku, it.name, it.location].some((v) => v && v.toLowerCase().includes(q)))
    .slice(0, 12);
  return NextResponse.json({ items });
}
