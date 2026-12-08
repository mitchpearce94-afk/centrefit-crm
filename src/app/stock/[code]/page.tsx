import Link from "next/link";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { hasPermission, loadPermissionsFor } from "@/lib/auth/permissions";
import { resolveStockStaff } from "@/lib/inventory/stock-device";
import { todaysJobsForStaff } from "@/lib/receipts/snap";
import { StockPair } from "../stock-pair";
import { MoveForm, type BinItem, type JobChoice } from "./move-form";

export const dynamic = "force-dynamic";

/**
 * /stock/<bin code> — what the QR label on a bin opens (docs/inventory-CONTEXT.md D10).
 * Shows the bin, then: Take out / Put back → how many → which job → Send.
 */
export default async function BinPage({ params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params;
  const code = decodeURIComponent(raw).trim();
  const auth = await resolveStockStaff();
  if (!auth) return <StockPair next={`/stock/${encodeURIComponent(code)}`} />;

  const svc = createServiceRoleClient();
  const perms = await loadPermissionsFor(svc, auth.staff.id);
  const canScan = !!perms && hasPermission(perms, "inventory.scan");

  const { data: row } = await svc
    .from("inventory_items")
    .select("id, bin_code, qty_on_hand, reorder_point, location, product:quote_products(name, sku, category, image_url)")
    .ilike("bin_code", code)
    .maybeSingle();

  if (!row) {
    return (
      <Shell>
        <p className="text-lg font-semibold">No bin &ldquo;{code}&rdquo;</p>
        <p className="mt-1 text-sm text-white/60">That label isn&rsquo;t in inventory any more. Check the Inventory page or scan another bin.</p>
        <Link href="/stock" className="mt-6 inline-block rounded-xl bg-amber-400 px-5 py-3 font-semibold text-[#0b1220]">
          Scan another
        </Link>
      </Shell>
    );
  }
  if (!canScan) {
    return (
      <Shell>
        <p className="text-lg font-semibold">No access</p>
        <p className="mt-1 text-sm text-white/60">Your login can&rsquo;t move stock. Ask Mitchell or Sue to turn on &ldquo;Scan stock in / out&rdquo; for you.</p>
      </Shell>
    );
  }

  const product = (Array.isArray(row.product) ? row.product[0] : row.product) as BinItem["product"];
  const item: BinItem = {
    id: row.id as string,
    bin_code: row.bin_code as string,
    qty_on_hand: Number(row.qty_on_hand),
    reorder_point: row.reorder_point == null ? null : Number(row.reorder_point),
    location: (row.location as string | null) ?? null,
    product,
  };

  // Jobs: today's for this tech first, then every open job for the search box.
  const { data: completionStatuses } = await svc.from("statuses").select("id").eq("phase", "completion");
  const completionIds = (completionStatuses ?? []).map((s) => s.id);
  let jobsQuery = svc
    .from("jobs")
    .select("id, number, reference, customer:customers(name), site:customer_sites(name)")
    .order("number", { ascending: false })
    .limit(400);
  if (completionIds.length > 0) jobsQuery = jobsQuery.not("status_id", "in", `(${completionIds.join(",")})`);
  const [{ data: jobRows }, today] = await Promise.all([jobsQuery, todaysJobsForStaff(svc, auth.staff.id)]);

  const unwrap = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null);
  const jobs: JobChoice[] = ((jobRows ?? []) as unknown as Array<{
    id: string; number: string | null; reference: string | null;
    customer: { name: string } | { name: string }[] | null;
    site: { name: string | null } | { name: string | null }[] | null;
  }>).map((j) => {
    const site = unwrap(j.site);
    const customer = unwrap(j.customer);
    return { id: j.id, number: j.number, label: [j.number, site?.name ?? customer?.name, j.reference].filter(Boolean).join(" · ") };
  });
  const todayIds = new Set(today.map((j) => j.id));
  const todayJobs = jobs.filter((j) => todayIds.has(j.id));

  return <MoveForm item={item} jobs={jobs} todayJobs={todayJobs} staffName={auth.staff.display_name} needsPairing={!auth.viaDevice} />;
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="px-6 pt-[max(env(safe-area-inset-top),24px)]">{children}</div>;
}
