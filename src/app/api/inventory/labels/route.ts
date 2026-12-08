import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { currentUserHasPermission } from "@/lib/auth/permissions";
import { renderBinLabelsPdf, type LabelLayout } from "@/lib/inventory/labels";

/**
 * GET /api/inventory/labels?ids=<a,b,c>&layout=sheet|single — bin QR labels as
 * a PDF (docs/inventory-CONTEXT.md D10). No ids = every tracked item, in bin
 * code order. Needs inventory.view.
 */
export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!(await currentUserHasPermission("inventory.view")) && !(await currentUserHasPermission("inventory.manage"))) {
    return NextResponse.json({ error: "No access to inventory" }, { status: 403 });
  }

  const ids = (req.nextUrl.searchParams.get("ids") ?? "").split(",").map((s) => s.trim()).filter((s) => /^[0-9a-f-]{36}$/i.test(s));
  const layout: LabelLayout = req.nextUrl.searchParams.get("layout") === "single" ? "single" : "sheet";

  const svc = createServiceRoleClient();
  let q = svc.from("inventory_items").select("id, bin_code, location, product:quote_products(name, sku)").order("bin_code");
  if (ids.length > 0) q = q.in("id", ids);
  const { data, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data || data.length === 0) return NextResponse.json({ error: "No bins to print" }, { status: 404 });

  const labels = data.map((r) => {
    const p = (Array.isArray(r.product) ? r.product[0] : r.product) as { name: string; sku: string | null } | null;
    return { bin_code: r.bin_code as string, name: p?.name ?? "Stock item", sku: p?.sku ?? null, location: (r.location as string | null) ?? null };
  });

  const baseUrl = process.env.NEXT_PUBLIC_APP_URL || `${req.nextUrl.protocol}//${req.nextUrl.host}`;
  let pdf: Buffer;
  try {
    pdf = await renderBinLabelsPdf(labels, { baseUrl, layout });
  } catch (err) {
    return NextResponse.json({ error: `Label render failed: ${err instanceof Error ? err.message : String(err)}` }, { status: 500 });
  }
  const name = labels.length === 1 ? `Bin label ${labels[0].bin_code}` : `Bin labels (${labels.length})`;
  return new NextResponse(new Uint8Array(pdf), {
    headers: { "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${name}.pdf"` },
  });
}
