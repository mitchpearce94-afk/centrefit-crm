import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

/**
 * Company-wide procurement payment gate switch (2026-12-10).
 *
 * POST { enabled: boolean, note?: string } flips
 * billing_settings.procurement_payment_gate. OFF = every accepted job can
 * enter procurement and order stock before the customer has paid (the
 * >$1,000 entry check and the board's PP1 hold both stand down). ON = the
 * original guard, with per-job waivers (waive-gate) still honoured.
 *
 * Money guard, so the same owner check as the per-job waiver and the
 * Finance tab: only Mitchell.
 */
const OWNER_EMAIL = "mitchell@centrefit.com.au";

export async function POST(req: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.email?.toLowerCase() !== OWNER_EMAIL) {
    return NextResponse.json({ error: "Only Mitchell can change the payment gate" }, { status: 403 });
  }

  let enabled: boolean | null = null;
  let note: string | null = null;
  try {
    const body = (await req.json()) as { enabled?: unknown; note?: string };
    if (typeof body.enabled === "boolean") enabled = body.enabled;
    note = body.note?.trim() || null;
  } catch {
    /* fall through to the validation below */
  }
  if (enabled === null) return NextResponse.json({ error: "Send { enabled: true | false }" }, { status: 400 });

  const { data, error } = await supabase
    .from("billing_settings")
    .update({
      procurement_payment_gate: enabled,
      procurement_payment_gate_changed_at: new Date().toISOString(),
      procurement_payment_gate_changed_by: user.id, // staff.id = auth user id
      procurement_payment_gate_note: note,
    })
    .not("id", "is", null)
    .select("id, procurement_payment_gate");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data || data.length === 0) return NextResponse.json({ error: "Billing settings row not found" }, { status: 404 });

  return NextResponse.json({ ok: true, enabled: data[0].procurement_payment_gate });
}
