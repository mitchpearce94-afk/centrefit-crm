import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";
import { markStaff } from "@/lib/cortex-api/jobs";
import { CLOSE_STATUSES, fetchQuoteByRef, shapeQuote, type CloseStatus } from "@/lib/cortex-api/quotes";
import { autoTransitionJobStatusServer } from "@/lib/job-status-transitions.server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/cortex/quotes/CF-2026-0116/status  { status, reason }
 * Close a quote without accepting it: declined | lost | superseded | expired.
 * "accepted" and "sent" stay human actions in the CRM (the Send modal and the
 * customer's response link). Accepted quotes are refused — they may carry
 * invoices. The reason lands on the quote (closed_reason) and, when the quote
 * has a job, as a system note on the job. declined/lost also move the job the
 * same way the quote page does (quote_declined transition).
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ ref: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { ref: raw } = await ctx.params;
  const db = createServiceRoleClient();
  const quote = await fetchQuoteByRef(db, decodeURIComponent(raw));
  if (!quote) return bad(`No quote ${raw}`, 404);

  const b = await readJsonBody(req);
  const status = (typeof b.status === "string" ? b.status.trim().toLowerCase() : "") as CloseStatus;
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (!CLOSE_STATUSES.includes(status)) return bad(`status must be one of: ${CLOSE_STATUSES.join(", ")}`);
  if (reason.length < 3) return bad("reason required (who said what, or why it is being closed).");
  if (quote.status === "accepted") return bad(`${quote.ref} is accepted — closing it is a CRM action (it may have invoices).`, 409);
  if (quote.status === status) return ok({ changed: false, quote: shapeQuote(quote) });

  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = { status, closed_reason: reason };
  if (status === "declined" || status === "lost") patch.declined_at = nowIso;
  if (status === "expired" && (!quote.expires_at || Date.parse(quote.expires_at) > Date.now())) patch.expires_at = nowIso;

  const { error } = await db.from("quotes").update(patch).eq("id", quote.id);
  if (error) return bad(error.message, 500);

  const mark = await markStaff(db);
  if (quote.job_id) {
    await db.from("job_notes").insert({
      job_id: quote.job_id,
      staff_id: mark?.id ?? null,
      content: `Quote ${quote.ref} marked ${status} via Cortex (Mark) — ${reason}`,
      type: "system",
      is_system: true,
    });
    if (status === "declined" || status === "lost") {
      try { await autoTransitionJobStatusServer(quote.job_id, "quote_declined", db); } catch (err) { console.error("[cortex quote status] job transition failed", err); }
    }
  }

  const full = await fetchQuoteByRef(db, quote.id);
  return ok({ changed: true, from: quote.status, status, quote: full ? shapeQuote(full) : null });
}
