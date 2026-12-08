import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";
import { markStaff, resolveCustomer, resolveSite, one } from "@/lib/cortex-api/jobs";
import { cloneQuote, fetchQuoteByRef, shapeQuote, quoteUrl } from "@/lib/cortex-api/quotes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/cortex/quotes/CF-2026-0116/revise
 *   { customer?, client_name?, site?, supersede_source?: true, note? }
 * Clones the quote to a NEW DRAFT on the same job (same sizing, lines, extras,
 * scope — same sell prices), optionally re-parented to another customer / site.
 * The source is marked `superseded` unless `supersede_source: false` (accepted
 * sources are never touched). Editing prices and sending stay in the CRM:
 * the response carries the new quote's url for Mark to review and send.
 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ ref: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { ref: raw } = await ctx.params;
  const db = createServiceRoleClient();
  const source = await fetchQuoteByRef(db, decodeURIComponent(raw));
  if (!source) return bad(`No quote ${raw}`, 404);

  const b = await readJsonBody(req);
  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
  const supersede = b.supersede_source !== false;

  let customerId: string | null = null, customerName: string | null = null;
  if (str("customer")) {
    const c = await resolveCustomer(db, str("customer"));
    if (!c.match) return bad(c.candidates.length ? `Which customer? ${c.candidates.map((x) => x.name).join(" / ")}` : `No customer matches "${str("customer")}"`, c.candidates.length ? 409 : 404, { candidates: c.candidates });
    customerId = c.match.id; customerName = c.match.name;
  }
  let siteId: string | null = null, siteName: string | null = null, siteAddress: string | null = null;
  if (str("site")) {
    const s = await resolveSite(db, str("site"), customerId);
    if (!s.match) return bad(s.candidates.length ? `Which site? ${s.candidates.map((x) => `${x.customer ?? "?"} — ${x.name}`).join(" / ")}` : `No site matches "${str("site")}"`, s.candidates.length ? 409 : 404, { candidates: s.candidates });
    siteId = s.match.id; siteName = s.match.name;
    const { data: full } = await db.from("customer_sites").select("address, suburb, state, postcode").eq("id", siteId).maybeSingle();
    if (full) siteAddress = [full.address, full.suburb, full.state, full.postcode].filter(Boolean).join(", ") || null;
    if (!customerId) customerId = s.match.customer_id;
  }
  const clientName = str("client_name") || (customerId && customerId !== source.customer_id ? customerName : null);

  const mark = await markStaff(db);
  // quotes.created_by is the wizard's auth user id; the staff table has no
  // link to auth users, so API-made revisions carry null (the job note names Mark).
  const result = await cloneQuote(db, source.id, { createdBy: null, customerId, clientName, siteId, siteName, siteAddress });
  if ("error" in result) return bad(result.error, result.status);

  const notes: string[] = [];
  let sourceStatus = source.status;
  if (supersede && source.status !== "accepted" && source.status !== "superseded") {
    const { error } = await db.from("quotes").update({ status: "superseded", closed_reason: `Superseded by ${result.ref}` }).eq("id", source.id);
    if (!error) sourceStatus = "superseded"; else notes.push(`Source not superseded: ${error.message}`);
  } else if (supersede && source.status === "accepted") {
    notes.push("Source is accepted — left as is.");
  }

  if (source.job_id) {
    const why = str("note") ? ` — ${str("note")}` : "";
    await db.from("job_notes").insert({
      job_id: source.job_id,
      staff_id: mark?.id ?? null,
      content: `Quote ${source.ref} revised as ${result.ref} via Cortex (Mark)${clientName ? ` for ${clientName}` : ""}${sourceStatus === "superseded" ? ` (${source.ref} superseded)` : ""}${why}`,
      type: "system",
      is_system: true,
    });
  }

  const created = await fetchQuoteByRef(db, result.id);
  return ok({
    created: true,
    quote: created ? shapeQuote(created) : { id: result.id, ref: result.ref, url: quoteUrl(result.id) },
    source: { ref: source.ref, status: sourceStatus, job: one(source.job)?.number ?? null },
    next: `Review and send from ${quoteUrl(result.id)} (Edit Quote → Send to Customer…).`,
    notes,
  }, 201);
}
