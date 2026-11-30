import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { attachExistingMandate } from "@/lib/recurring/attach-mandate";
import { isISODate } from "@/lib/recurring/prorata";
import { brisbaneDateISO } from "@/lib/dates";

/**
 * POST /api/recurring-plans/[id]/attach-mandate
 *
 * Staff action from the plan page: put an already-signed GoCardless mandate
 * on a pending plan and activate it. Creates the Xero RepeatingInvoice + GC
 * subscription from `firstInvoiceDate` (the billing day) and, when the
 * service started earlier, a one-off pro-rata invoice + debit. See
 * docs/recurring-shared-mandate-CONTEXT.md.
 *
 * Body: {
 *   mandateId: "MD…",
 *   firstInvoiceDate: "YYYY-MM-DD",          // today or later
 *   serviceStartDate?: "YYYY-MM-DD" | null,  // < firstInvoiceDate → pro-rata stub
 *   yearlyFirstInvoiceDate?: "YYYY-MM-DD" | null
 * }
 *
 * Money moves on the dates returned — nothing is emailed from here. The
 * pro-rata invoice is sent by the staffer afterwards via /api/invoices/[id]/send.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id: planId } = await ctx.params;
  let body: {
    mandateId?: string;
    firstInvoiceDate?: string;
    serviceStartDate?: string | null;
    yearlyFirstInvoiceDate?: string | null;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const mandateId = body.mandateId?.trim() ?? "";
  if (!/^MD[A-Z0-9]+$/i.test(mandateId)) {
    return NextResponse.json({ error: "mandateId must look like 'MD000123…'" }, { status: 400 });
  }
  const today = brisbaneDateISO();
  if (!isISODate(body.firstInvoiceDate)) {
    return NextResponse.json({ error: "firstInvoiceDate must be YYYY-MM-DD" }, { status: 400 });
  }
  if (body.firstInvoiceDate < today) {
    return NextResponse.json({ error: "firstInvoiceDate cannot be in the past" }, { status: 400 });
  }
  let serviceStartDate: string | null = null;
  if (body.serviceStartDate) {
    if (!isISODate(body.serviceStartDate)) {
      return NextResponse.json({ error: "serviceStartDate must be YYYY-MM-DD" }, { status: 400 });
    }
    if (body.serviceStartDate >= body.firstInvoiceDate) {
      return NextResponse.json({ error: "serviceStartDate must be before firstInvoiceDate (otherwise there is nothing to pro-rata)" }, { status: 400 });
    }
    serviceStartDate = body.serviceStartDate;
  }
  let yearlyFirstInvoiceDate: string | null = null;
  if (body.yearlyFirstInvoiceDate) {
    if (!isISODate(body.yearlyFirstInvoiceDate) || body.yearlyFirstInvoiceDate < today) {
      return NextResponse.json({ error: "yearlyFirstInvoiceDate must be YYYY-MM-DD, today or later" }, { status: 400 });
    }
    yearlyFirstInvoiceDate = body.yearlyFirstInvoiceDate;
  }

  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorised" }, { status: 401 });

  // RLS-visible check first so a staffer can't attach to a plan they can't see.
  const { data: visible } = await supabase.from("recurring_plans").select("id").eq("id", planId).maybeSingle();
  if (!visible) return NextResponse.json({ error: "Plan not found" }, { status: 404 });

  const { data: staff } = await supabase.from("staff").select("id").eq("user_id", user.id).maybeSingle();

  const svc = createServiceRoleClient();
  const result = await attachExistingMandate(svc, planId, {
    mandateId,
    firstInvoiceDate: body.firstInvoiceDate,
    serviceStartDate,
    yearlyFirstInvoiceDate,
    staffId: staff?.id ?? null,
  });
  if (!result.ok) return NextResponse.json({ error: result.reason }, { status: 409 });
  return NextResponse.json(result);
}
