import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { getCurrentStaff } from "@/lib/auth/current-staff";
import { pairedDeviceCookieOptions } from "@/lib/auth/paired-device";
import { mintStockDevice, resolveStockDeviceStaff, STOCK_DEVICE } from "@/lib/inventory/stock-device";

/**
 * POST /api/stock/pair — pair this phone with the signed-in staff member so
 * the Stock app opens straight into the scanner from then on. Deliberately
 * NOT in the middleware public list: pairing always rides a full
 * MFA-satisfied CRM session (or the passkey tap on the pairing screen).
 */
export async function POST() {
  const staff = await getCurrentStaff();
  if (!staff?.is_active) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  const store = await cookies();
  const cookieOpts = pairedDeviceCookieOptions();

  const existing = await resolveStockDeviceStaff();
  if (existing?.id === staff.id) {
    const raw = store.get(STOCK_DEVICE.cookie)?.value;
    if (raw) {
      store.set(STOCK_DEVICE.cookie, raw, cookieOpts);
      return NextResponse.json({ ok: true, paired: "existing" });
    }
  }

  const svc = createServiceRoleClient();
  const value = await mintStockDevice(svc, staff.id);
  store.set(STOCK_DEVICE.cookie, value, cookieOpts);
  return NextResponse.json({ ok: true, paired: "new" });
}
