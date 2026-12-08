import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad } from "@/lib/cortex-api/auth";
import { fetchQuoteByRef, fetchQuoteLines, shapeQuote } from "@/lib/cortex-api/quotes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET /api/cortex/quotes/CF-2026-0116 — one quote in full: id, page url, who it
 * went to, dates, sell total, line items and extras (sell side only), linked job.
 * Accepts "CF-2026-0116", "0116" (this year) or the quote id.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ ref: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { ref: raw } = await ctx.params;
  const db = createServiceRoleClient();
  const quote = await fetchQuoteByRef(db, decodeURIComponent(raw));
  if (!quote) return bad(`No quote ${raw}`, 404);
  const { lines, extras } = await fetchQuoteLines(db, quote.id);
  const lineTotal = Math.round(lines.reduce((s, l) => s + l.line_sell, 0) * 100) / 100;
  const extrasTotal = Math.round(extras.reduce((s, e) => s + e.sell, 0) * 100) / 100;
  return ok({
    quote: shapeQuote(quote),
    lines,
    extras,
    summary: {
      line_count: lines.length,
      customer_supplied_count: lines.filter((l) => l.customer_supplied).length,
      materials_sell_ex_gst: lineTotal,
      extras_sell_ex_gst: extrasTotal,
    },
  });
}
