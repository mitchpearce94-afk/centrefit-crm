import "server-only";
import { NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { hasPermission, loadPermissionsFor } from "@/lib/auth/permissions";
import { resolveStockStaff } from "@/lib/inventory/stock-device";
import type { CurrentStaff } from "@/lib/auth/current-staff";

/** Session (MFA) or paired Stock device, and the staff member must hold inventory.scan. */
export async function requireScanner(): Promise<{ staff: CurrentStaff } | { error: NextResponse }> {
  const auth = await resolveStockStaff();
  if (!auth) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  const svc = createServiceRoleClient();
  const ctx = await loadPermissionsFor(svc, auth.staff.id);
  if (!ctx || !hasPermission(ctx, "inventory.scan")) {
    return { error: NextResponse.json({ error: "You don't have permission to scan stock" }, { status: 403 }) };
  }
  return { staff: auth.staff };
}
