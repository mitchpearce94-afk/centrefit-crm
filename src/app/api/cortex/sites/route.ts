import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad } from "@/lib/cortex-api/auth";
import { one } from "@/lib/cortex-api/jobs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/cortex/sites?q=albion[&customer_id=] — sites (ids) with their customer, matching name / suburb / address. */
export async function GET(req: NextRequest) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const p = req.nextUrl.searchParams;
  const q = (p.get("q") ?? "").trim();
  const customerId = (p.get("customer_id") ?? "").trim();
  if (q.length < 2 && !customerId) return bad("q must be at least 2 characters (or give customer_id)");
  const db = createServiceRoleClient();
  let query = db
    .from("customer_sites")
    .select("id, name, address, suburb, state, postcode, customer_id, invoice_name, customer:customers(id, name)")
    .order("name")
    .limit(30);
  if (q.length >= 2) { const like = `%${q}%`; query = query.or(`name.ilike.${like},suburb.ilike.${like},address.ilike.${like}`); }
  if (customerId) query = query.eq("customer_id", customerId);
  const { data, error } = await query;
  if (error) return bad(error.message, 500);
  return ok({
    count: (data ?? []).length,
    sites: (data ?? []).map((s) => {
      const c = one(s.customer as { id: string; name: string } | { id: string; name: string }[] | null);
      return {
        id: s.id, name: s.name, address: [s.address, s.suburb, s.state, s.postcode].filter(Boolean).join(" ") || null,
        suburb: s.suburb, state: s.state, invoice_name: s.invoice_name ?? null,
        customer_id: s.customer_id, customer: c?.name ?? null,
      };
    }),
  });
}
