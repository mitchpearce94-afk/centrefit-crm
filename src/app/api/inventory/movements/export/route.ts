import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { currentUserHasPermission } from "@/lib/auth/permissions";

/**
 * GET /api/inventory/movements/export?from=YYYY-MM-DD&to=YYYY-MM-DD&staff=<id>&job=<id>&reason=<r>&source=scan
 * The "who took what" report as CSV (docs/inventory-CONTEXT.md D10). Needs inventory.view.
 */
export async function GET(req: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (!(await currentUserHasPermission("inventory.view")) && !(await currentUserHasPermission("inventory.manage"))) {
    return NextResponse.json({ error: "No access to inventory" }, { status: 403 });
  }

  const p = req.nextUrl.searchParams;
  const from = p.get("from");
  const to = p.get("to");
  const staff = p.get("staff");
  const job = p.get("job");
  const reason = p.get("reason");
  const source = p.get("source");

  const svc = createServiceRoleClient();
  let q = svc
    .from("inventory_movements")
    .select("created_at, delta, qty_after, reason, source, note, item:inventory_items(bin_code, location), product:quote_products(name, sku), staff:staff(display_name), job:jobs(number)")
    .order("created_at", { ascending: false })
    .limit(5000);
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) q = q.gte("created_at", `${from}T00:00:00+10:00`);
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) q = q.lte("created_at", `${to}T23:59:59.999+10:00`);
  if (staff && /^[0-9a-f-]{36}$/i.test(staff)) q = q.eq("staff_id", staff);
  if (job && /^[0-9a-f-]{36}$/i.test(job)) q = q.eq("job_id", job);
  if (reason) q = q.eq("reason", reason);
  if (source) q = q.eq("source", source);
  const { data, error } = await q;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const one = <T,>(v: unknown): T | null => (Array.isArray(v) ? (v[0] as T) ?? null : (v as T | null));
  const esc = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["When (Brisbane)", "Who", "Bin", "SKU", "Product", "Change", "After", "Reason", "Job", "Source", "Note", "Location"];
  const lines = [header.join(",")];
  for (const r of data ?? []) {
    const item = one<{ bin_code: string; location: string | null }>(r.item);
    const product = one<{ name: string; sku: string | null }>(r.product);
    const who = one<{ display_name: string }>(r.staff);
    const jobRow = one<{ number: string }>(r.job);
    const when = new Date(r.created_at as string).toLocaleString("en-AU", { timeZone: "Australia/Brisbane", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
    lines.push([when, who?.display_name ?? "", item?.bin_code ?? "", product?.sku ?? "", product?.name ?? "", Number(r.delta), Number(r.qty_after), r.reason, jobRow?.number ?? "", r.source ?? (r.reason === "job_allocation" || r.reason === "job_release" ? "procurement" : "web"), r.note ?? "", item?.location ?? ""].map(esc).join(","));
  }
  const name = `Stock movements${from ? ` ${from}` : ""}${to ? ` to ${to}` : ""}.csv`;
  return new NextResponse(lines.join("\r\n"), {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
  });
}
