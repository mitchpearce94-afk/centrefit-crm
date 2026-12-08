import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";
import { markStaff } from "@/lib/cortex-api/jobs";
import { fetchQuoteByRef, shapeQuote } from "@/lib/cortex-api/quotes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CHANNELS = ["email", "phone", "sms", "in_person", "other"];

/**
 * POST /api/cortex/quotes/CF-2026-0116/followup  { note, channel? }
 * Records that the customer was chased: stamps followup_sent_at + followup_count
 * (the Quoting "Follow-up" tab and the daily stats stop flagging the quote for
 * another 7 days from this moment) and writes the note as a job update on the
 * linked job in Mark's name. Nothing is emailed.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ ref: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { ref: raw } = await ctx.params;
  const db = createServiceRoleClient();
  const quote = await fetchQuoteByRef(db, decodeURIComponent(raw));
  if (!quote) return bad(`No quote ${raw}`, 404);

  const b = await readJsonBody(req);
  const note = typeof b.note === "string" ? b.note.trim() : "";
  const channel = typeof b.channel === "string" ? b.channel.trim().toLowerCase().replace(/[\s-]+/g, "_") : "other";
  if (note.length < 3) return bad("note required (what was said / sent).");
  if (!CHANNELS.includes(channel)) return bad(`channel must be one of: ${CHANNELS.join(", ")}`);
  if (quote.status !== "sent") return bad(`${quote.ref} is ${quote.status} — only sent quotes take a follow-up.`, 409);

  const nowIso = new Date().toISOString();
  const { error } = await db.from("quotes").update({ followup_sent_at: nowIso, followup_count: (quote.followup_count ?? 0) + 1 }).eq("id", quote.id);
  if (error) return bad(error.message, 500);

  const mark = await markStaff(db);
  if (quote.job_id) {
    await db.from("job_updates").insert({
      job_id: quote.job_id,
      staff_id: mark?.id ?? null,
      content: `Quote ${quote.ref} follow-up (${channel.replace("_", " ")}): ${note}`.slice(0, 4000),
    });
  }
  const full = await fetchQuoteByRef(db, quote.id);
  return ok({ recorded: true, at: nowIso, followups: (quote.followup_count ?? 0) + 1, quote: full ? shapeQuote(full) : null }, 201);
}
