import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad } from "@/lib/cortex-api/auth";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/cortex/customers?q=workspace — customers (ids) with their sites and primary contact, for the job / quote write endpoints. */
export async function GET(req: NextRequest) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length < 2) return bad("q must be at least 2 characters");
  const db = createServiceRoleClient();
  const { data, error } = await db
    .from("customers")
    .select("id, name, type, billing_email, is_active, created_at, sites:customer_sites(id, name, suburb, state), contacts:customer_contacts(name, email, phone, mobile, is_primary)")
    .ilike("name", `%${q}%`)
    .order("name")
    .limit(20);
  if (error) return bad(error.message, 500);
  return ok({
    count: (data ?? []).length,
    customers: (data ?? []).map((c) => {
      const contacts = Array.isArray(c.contacts) ? c.contacts : [];
      const primary = contacts.find((x) => x.is_primary) ?? contacts[0] ?? null;
      return {
        id: c.id, name: c.name, type: c.type, active: c.is_active !== false, billing_email: c.billing_email ?? null,
        contact: primary ? { name: primary.name, email: primary.email, phone: primary.mobile || primary.phone || null } : null,
        sites: (Array.isArray(c.sites) ? c.sites : []).map((s) => ({ id: s.id, name: s.name, suburb: s.suburb, state: s.state })),
        created_at: c.created_at,
      };
    }),
  });
}
