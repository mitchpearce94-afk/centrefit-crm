import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createServiceRoleClient } from "@/lib/supabase/service";
import { brisbaneDateISO } from "@/lib/dates";

/**
 * GET /api/stats/schedule?from=YYYY-MM-DD&days=14 — read-only schedule for
 * Mitchell's Cortex Wall (17 Dec 2026: one calendar that merges CRM jobs
 * with his Outlook meetings). Same gate and rails as /api/stats/daily:
 * `Authorization: Bearer <STATS_READONLY_TOKEN>`, SELECT only, no money.
 *
 * Returns every schedule entry whose date range touches [from, from+days):
 * jobs (number, customer, site, status, technician) and the CRM's own
 * events/reminders (title, technician). Dates are Brisbane calendar dates,
 * times are the stored local HH:MM (no zone), end_date only for multi-day.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_DAYS = 31;

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 30;
let windowStart = 0;
let windowCount = 0;

function tokenMatches(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00+10:00`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

interface Row {
  id: string;
  entry_type: "job" | "event" | "reminder";
  title: string | null;
  schedule_date: string;
  end_date: string | null;
  start_time: string | null;
  end_time: string | null;
  notes: string | null;
  job: { number: string; reference: string | null; customer: { name: string } | null; site: { name: string } | null; status: { name: string } | null } | null;
  staff: { display_name: string; initials: string; colour: string } | null;
}

export async function GET(req: NextRequest) {
  const expected = process.env.STATS_READONLY_TOKEN;
  if (!expected) {
    return NextResponse.json({ error: "Stats endpoint not configured" }, { status: 503, headers: NO_STORE });
  }
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match || !tokenMatches(match[1].trim(), expected)) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401, headers: NO_STORE });
  }

  const nowMs = Date.now();
  if (nowMs - windowStart > WINDOW_MS) {
    windowStart = nowMs;
    windowCount = 0;
  }
  if (++windowCount > MAX_PER_WINDOW) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers: { ...NO_STORE, "Retry-After": "60" } });
  }

  const today = brisbaneDateISO();
  const fromParam = req.nextUrl.searchParams.get("from") ?? "";
  const from = /^\d{4}-\d{2}-\d{2}$/.test(fromParam) ? fromParam : today;
  const days = Math.min(MAX_DAYS, Math.max(1, Number(req.nextUrl.searchParams.get("days") ?? 14) || 14));
  const to = addDays(from, days - 1); // inclusive

  try {
    const supabase = createServiceRoleClient();
    const { data, error } = await supabase
      .from("schedule_entries")
      .select(
        "id, entry_type, title, schedule_date, end_date, start_time, end_time, notes, " +
          "job:jobs(number, reference, customer:customers(name), site:customer_sites(name), status:statuses(name)), " +
          // two FKs to staff (staff_id, created_by) — PostgREST needs the one we mean
          "staff:staff!schedule_entries_staff_id_fkey(display_name, initials, colour)",
      )
      .lte("schedule_date", to)
      .or(`schedule_date.gte.${from},end_date.gte.${from}`)
      .order("schedule_date", { ascending: true })
      .order("start_time", { ascending: true, nullsFirst: true })
      .limit(500);
    if (error) throw error;

    const entries = ((data ?? []) as unknown as Row[]).map((r) => ({
      id: r.id,
      type: r.entry_type,
      date: r.schedule_date,
      end_date: r.end_date && r.end_date !== r.schedule_date ? r.end_date : null,
      start: r.start_time ? r.start_time.slice(0, 5) : null,
      end: r.end_time ? r.end_time.slice(0, 5) : null,
      title: r.entry_type === "job" && r.job
        ? `${r.job.number} · ${r.job.site?.name || r.job.customer?.name || r.job.reference || "job"}`
        : (r.title || "").trim() || r.entry_type,
      job: r.job
        ? { number: r.job.number, reference: r.job.reference, customer: r.job.customer?.name ?? null, site: r.job.site?.name ?? null, status: r.job.status?.name ?? null }
        : null,
      staff: r.staff ? { name: r.staff.display_name, initials: r.staff.initials, colour: r.staff.colour } : null,
      notes: r.notes ? r.notes.slice(0, 200) : null,
    }));

    return NextResponse.json(
      { generated_at: new Date().toISOString(), today, from, to, days, count: entries.length, entries },
      { headers: NO_STORE },
    );
  } catch (err) {
    console.error("[stats/schedule]", err);
    return NextResponse.json({ error: "Failed to build schedule" }, { status: 500, headers: NO_STORE });
  }
}
