import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";
import { markStaff } from "@/lib/cortex-api/jobs";
import { QUOTE_STATUSES, fetchQuoteByRef, shapeQuote, type QuoteStatus } from "@/lib/cortex-api/quotes";
import { autoTransitionJobStatusServer } from "@/lib/job-status-transitions.server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/cortex/quotes/CF-2026-0116/status  { status, reason? }
 * Set any quote status: draft | sent | accepted | declined | lost | superseded | expired
 * (Mitchell, 8 Dec 2026: no rails — Mark's Cortex may do whatever Mark can).
 * Mirrors the quote page: sent stamps sent_at ("Mark as Sent" — nothing is
 * emailed; use POST /api/quotes/send as Mark for a real send), accepted stamps
 * accepted_at, declined/lost stamp declined_at, draft clears the send/accept/
 * decline fields ("Revert to Draft"). The linked job follows the same
 * quote_sent / quote_accepted / quote_declined transitions. A reason is
 * required for the closing statuses and lands in closed_reason + a job note.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ ref: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { ref: raw } = await ctx.params;
  const db = createServiceRoleClient();
  const quote = await fetchQuoteByRef(db, decodeURIComponent(raw));
  if (!quote) return bad(`No quote ${raw}`, 404);

  const b = await readJsonBody(req);
  const status = (typeof b.status === "string" ? b.status.trim().toLowerCase() : "") as QuoteStatus;
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (!QUOTE_STATUSES.includes(status)) return bad(`status must be one of: ${QUOTE_STATUSES.join(", ")}`);
  const closing = status === "declined" || status === "lost" || status === "superseded" || status === "expired";
  if (closing && reason.length < 3) return bad("reason required (who said what, or why it is being closed).");
  if (quote.status === status) return ok({ changed: false, quote: shapeQuote(quote) });

  const nowIso = new Date().toISOString();
  const patch: Record<string, unknown> = { status };
  if (closing) patch.closed_reason = reason;
  if (status === "declined" || status === "lost") patch.declined_at = nowIso;
  if (status === "expired" && (!quote.expires_at || Date.parse(quote.expires_at) > Date.now())) patch.expires_at = nowIso;
  if (status === "sent" && !quote.sent_at) patch.sent_at = nowIso;
  if (status === "accepted") patch.accepted_at = nowIso;
  if (status === "draft") Object.assign(patch, { sent_at: null, sent_to_email: null, response_token: null, accepted_at: null, declined_at: null, closed_reason: null });

  const { error } = await db.from("quotes").update(patch).eq("id", quote.id);
  if (error) return bad(error.message, 500);

  const mark = await markStaff(db);
  if (quote.job_id) {
    await db.from("job_notes").insert({
      job_id: quote.job_id,
      staff_id: mark?.id ?? null,
      content: `Quote ${quote.ref} marked ${status} via Cortex (Mark)${reason ? ` — ${reason}` : ""}`,
      type: "system",
      is_system: true,
    });
    const action = status === "sent" ? "quote_sent" : status === "accepted" ? "quote_accepted" : status === "declined" || status === "lost" ? "quote_declined" : null;
    if (action) {
      try { await autoTransitionJobStatusServer(quote.job_id, action, db); } catch (err) { console.error("[cortex quote status] job transition failed", err); }
    }
  }

  const full = await fetchQuoteByRef(db, quote.id);
  return ok({ changed: true, from: quote.status, status, quote: full ? shapeQuote(full) : null });
}
