import { NextRequest } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { cortexGate, ok, bad, readJsonBody } from "@/lib/cortex-api/auth";
import { shapeJob, normaliseJobNumber, fetchJobByNumber, one, resolveCustomer, resolveSite, categoryIdByName, markStaff } from "@/lib/cortex-api/jobs";
import { quoteUrl } from "@/lib/cortex-api/quotes";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** GET /api/cortex/jobs/CFA05256 — one job with its updates, notes and linked quotes (sell totals only). */
export async function GET(req: NextRequest, ctx: { params: Promise<{ number: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { number: raw } = await ctx.params;
  const number = normaliseJobNumber(raw);
  if (!number) return bad(`"${raw}" is not a job number`);
  const db = createServiceRoleClient();
  const job = await fetchJobByNumber(db, number);
  if (!job) return bad(`No job ${number}`, 404);

  const [updates, notes, quotes] = await Promise.all([
    db.from("job_updates").select("content, created_at, staff:staff!job_updates_staff_id_fkey(display_name)").eq("job_id", job.id).is("archived_at", null).order("created_at", { ascending: false }).limit(20),
    db.from("job_notes").select("title, content, type, created_at, staff:staff(display_name)").eq("job_id", job.id).order("created_at", { ascending: false }).limit(20),
    db.from("quotes").select("id, ref, status, client_name, sent_to_email, sent_at, accepted_at, expires_at, closed_reason, total:pricing_snapshot->>totalExGST").eq("job_id", job.id).order("created_at", { ascending: false }).limit(10),
  ]);

  return ok({
    job: shapeJob(job),
    updates: (updates.data ?? []).map((u) => ({ at: u.created_at, by: one(u.staff as { display_name: string } | { display_name: string }[] | null)?.display_name ?? null, content: u.content })),
    notes: (notes.data ?? []).map((n) => ({ at: n.created_at, by: one(n.staff as { display_name: string } | { display_name: string }[] | null)?.display_name ?? null, type: n.type, title: n.title, content: n.content })),
    quotes: (quotes.data ?? []).map((q) => ({
      id: q.id, ref: q.ref, url: quoteUrl(q.id), status: q.status, client: q.client_name, sent_to: q.sent_to_email,
      total_ex_gst: q.total != null ? Number(q.total) : null, sent_at: q.sent_at, accepted_at: q.accepted_at, expires_at: q.expires_at, closed_reason: q.closed_reason ?? null,
    })),
  });
}

/**
 * PATCH /api/cortex/jobs/CFA05256
 *   { customer?, site?, reparent_site?: false, update_quotes?: false,
 *     reference?, description?, category?, business_unit?, note? }
 * Re-parent a job to another customer and/or site, or fix its reference /
 * description / job type / business unit. A job's site must belong to its
 * customer: when only the customer changes and the current site sits under
 * the old customer, pass `site` (one of the new customer's sites) or
 * `reparent_site: true` to move the site across with the job (its contacts,
 * assets and history come with it — the usual answer when a club changed
 * hands). `update_quotes: true` also re-points the job's open (draft/sent)
 * quotes to the new customer. Every change is logged as a system note on
 * the job, "via Cortex (Mark)". No deletes; status changes use /status.
 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ number: string }> }) {
  const denied = cortexGate(req);
  if (denied) return denied;
  const { number: raw } = await ctx.params;
  const number = normaliseJobNumber(raw);
  if (!number) return bad(`"${raw}" is not a job number`);
  const db = createServiceRoleClient();
  const job = await fetchJobByNumber(db, number);
  if (!job) return bad(`No job ${number}`, 404);

  const b = await readJsonBody(req);
  const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string).trim() : "");
  const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
  const patch: Record<string, unknown> = {};
  const changes: string[] = [];
  const currentCustomer = one(job.customer);
  const currentSite = one(job.site);

  // Customer / site.
  let newCustomerId: string | null = null, newCustomerName: string | null = null;
  if (str("customer")) {
    const c = await resolveCustomer(db, str("customer"));
    if (!c.match) return bad(c.candidates.length ? `Which customer? ${c.candidates.map((x) => `${x.name} (${x.id.slice(0, 8)})`).join(" / ")} — pass the id` : `No customer matches "${str("customer")}"`, c.candidates.length ? 409 : 404, { candidates: c.candidates });
    if (c.match.id !== currentCustomer?.id) { newCustomerId = c.match.id; newCustomerName = c.match.name; }
  }
  let newSite: { id: string; name: string; customer_id: string } | null = null;
  if (str("site")) {
    const s = await resolveSite(db, str("site"), newCustomerId ?? currentCustomer?.id ?? null);
    if (!s.match) return bad(s.candidates.length ? `Which site? ${s.candidates.map((x) => `${x.customer ?? "?"} — ${x.name} (${x.id.slice(0, 8)})`).join(" / ")}` : `No site matches "${str("site")}"${newCustomerId ? ` under ${newCustomerName}` : ""}`, s.candidates.length ? 409 : 404, { candidates: s.candidates });
    if (s.match.id !== currentSite?.id) newSite = s.match;
    if (!newCustomerId && s.match.customer_id !== currentCustomer?.id) {
      // Site under a different customer → the job follows the site.
      const { data: c } = await db.from("customers").select("id, name").eq("id", s.match.customer_id).maybeSingle();
      newCustomerId = s.match.customer_id; newCustomerName = c?.name ?? null;
    }
  }
  let siteReparented = false;
  if (newCustomerId) {
    const siteForJob = newSite ?? (currentSite ? { id: currentSite.id, name: currentSite.name, customer_id: currentCustomer?.id ?? "" } : null);
    if (siteForJob && siteForJob.customer_id !== newCustomerId) {
      if (b.reparent_site !== true) {
        return bad(
          `Site "${siteForJob.name}" belongs to ${currentCustomer?.name ?? "another customer"}, not ${newCustomerName}. Pass "site" (one of ${newCustomerName}'s sites) or "reparent_site": true to move the site across with the job.`,
          409, { code: "SITE_UNDER_OTHER_CUSTOMER", site: siteForJob },
        );
      }
      const { error } = await db.from("customer_sites").update({ customer_id: newCustomerId }).eq("id", siteForJob.id);
      if (error) return bad(`Could not move site: ${error.message}`, 500);
      siteReparented = true;
      changes.push(`site "${siteForJob.name}" moved from ${currentCustomer?.name ?? "?"} to ${newCustomerName}`);
    }
    patch.customer_id = newCustomerId;
    changes.push(`customer ${currentCustomer?.name ?? "(none)"} → ${newCustomerName}`);
  }
  if (newSite) { patch.site_id = newSite.id; changes.push(`site ${currentSite?.name ?? "(none)"} → ${newSite.name}`); }

  // Text + categories.
  if (has("reference")) { const v = str("reference") || null; if (v !== job.reference) { patch.reference = v; changes.push(`reference "${job.reference ?? ""}" → "${v ?? ""}"`); } }
  if (has("description")) { const v = str("description") || null; if (v !== job.description) { patch.description = v; changes.push("description updated"); } }
  if (str("category")) {
    const id = await categoryIdByName(db, "job_type", str("category"));
    if (!id) return bad(`Unknown job category "${str("category")}"`, 404);
    patch.category_1_id = id; changes.push(`category → ${str("category")}`);
  }
  if (str("business_unit")) {
    const id = await categoryIdByName(db, "business_unit", str("business_unit"));
    if (!id) return bad(`Unknown business unit "${str("business_unit")}"`, 404);
    patch.category_2_id = id; changes.push(`business unit → ${str("business_unit")}`);
  }
  if (!Object.keys(patch).length && !siteReparented) return ok({ changed: false, number, job: shapeJob(job) });

  if (Object.keys(patch).length) {
    const { error } = await db.from("jobs").update(patch).eq("id", job.id);
    if (error) return bad(error.message, 500);
  }

  // Open quotes follow the customer only when asked.
  let quotesUpdated = 0;
  if (newCustomerId && b.update_quotes === true) {
    const qp: Record<string, unknown> = { customer_id: newCustomerId, client_name: newCustomerName };
    if (newSite) qp.site_id = newSite.id;
    const { data } = await db.from("quotes").update(qp).eq("job_id", job.id).in("status", ["draft", "sent"]).select("ref");
    quotesUpdated = (data ?? []).length;
    if (quotesUpdated) changes.push(`${quotesUpdated} open quote(s) re-pointed to ${newCustomerName}`);
  }

  const mark = await markStaff(db);
  await db.from("job_notes").insert({
    job_id: job.id,
    staff_id: mark?.id ?? null,
    content: `Job edited via Cortex (Mark): ${changes.join("; ")}${str("note") ? ` — ${str("note")}` : ""}`,
    type: "system",
    is_system: true,
  });

  const full = await fetchJobByNumber(db, number);
  return ok({ changed: true, number, changes, site_reparented: siteReparented, quotes_updated: quotesUpdated, job: full ? shapeJob(full) : null });
}
