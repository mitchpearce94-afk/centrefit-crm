import { createClient } from "@/lib/supabase/server";
import Link from "next/link";
import { JobFilters } from "./job-filters";

export default async function JobsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; phase?: string; status?: string; category?: string; period?: string; staff?: string; view?: string }>;
}) {
  const params = await searchParams;
  const supabase = await createClient();

  // Get current user for "My Jobs" default
  const { data: { user } } = await supabase.auth.getUser();
  const currentUserId = user?.id ?? "";

  // Per-staff default override for the "Assigned" filter. Stored on
  // staff.jobs_default_staff_filter — "all" means default to everyone,
  // a UUID means default to that staff member, NULL means fall back to the
  // role default: admins run ops and get everyone; field staff get "my jobs"
  // (Mitchell 2026-07-04).
  let staffDefaultFilter: string | null = null;
  let isAdmin = false;
  if (currentUserId) {
    const { data: meRow } = await supabase
      .from("staff")
      .select("jobs_default_staff_filter, role")
      .eq("id", currentUserId)
      .maybeSingle();
    staffDefaultFilter = meRow?.jobs_default_staff_filter ?? null;
    isAdmin = meRow?.role === "admin";
  }

  const isActiveView = !params.view || params.view === "active";
  const effectiveStaff = params.staff ?? staffDefaultFilter ?? (isAdmin ? "all" : currentUserId);
  const isAllStaff = effectiveStaff === "all";

  function localISO(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const now = new Date();
  const todayISO = localISO(now);
  const day = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - day + (day === 0 ? -6 : 1));
  const mondayISO = localISO(monday);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const sundayISO = localISO(sunday);

  const [statusesResult, categoriesResult, staffResult, scheduleResult] = await Promise.all([
    supabase.from("statuses").select("*").order("sort_order"),
    supabase.from("categories").select("*").eq("is_active", true).order("sort_order"),
    supabase.from("staff").select("id, display_name, initials, colour").eq("is_active", true).order("display_name"),
    // Fetch schedule entries for today/this week to filter jobs by scheduled date
    params.period
      ? supabase
          .from("schedule_entries")
          .select("job_id, schedule_date")
          .gte("schedule_date", params.period === "today" ? todayISO : mondayISO)
          .lte("schedule_date", params.period === "today" ? todayISO : sundayISO)
      : Promise.resolve({ data: null }),
  ]);

  // Search expansion (Sue 2026-05-19): PostgREST .or() can't OR across a
  // joined relation cleanly, so resolve customer/site name matches to ID
  // lists first, then include them in the jobs OR.
  let matchedCustomerIds: string[] = [];
  let matchedSiteIds: string[] = [];
  if (params.q) {
    const q = params.q;
    const [{ data: matchedCustomers }, { data: matchedSites }] = await Promise.all([
      supabase.from("customers").select("id").ilike("name", `%${q}%`),
      supabase.from("customer_sites").select("id").ilike("name", `%${q}%`),
    ]);
    matchedCustomerIds = (matchedCustomers ?? []).map((r) => r.id as string);
    matchedSiteIds = (matchedSites ?? []).map((r) => r.id as string);
  }

  // Statuses hidden from the Active view (the All tab shows everything).
  // Excluded in the query itself so the 100-row budget isn't burned on
  // completed jobs that would be discarded client-side (Mitchell 2026-08-17:
  // completed jobs must not appear when searching within Active). "Final
  // Invoice Sent" is NOT hidden — the job is still open for Sue's handovers
  // (Mitchell 2026-12-04).
  const HIDDEN_STATUSES = ["Complete", "Cancelled"];
  const hiddenStatusIds = (statusesResult.data ?? [])
    .filter((s: any) => HIDDEN_STATUSES.includes(s.name))
    .map((s: any) => s.id);

  let query = supabase
    .from("jobs")
    .select(
      "*, customer:customers(id, name), site:customer_sites(id, name), status:statuses(id, name, colour, phase), category_1:categories!category_1_id(id, name), category_2:categories!category_2_id(id, name), job_staff(staff:staff(id, display_name, initials, colour)), schedule_entries(schedule_date, start_time, end_time)"
    )
    .order("created_at", { ascending: false })
    .limit(100);

  if (isActiveView && hiddenStatusIds.length > 0) {
    query = query.not("status_id", "in", `(${hiddenStatusIds.join(",")})`);
  }

  if (params.q) {
    const q = params.q;
    const orClauses = [
      `number.ilike.%${q}%`,
      `reference.ilike.%${q}%`,
      `description.ilike.%${q}%`,
    ];
    if (matchedCustomerIds.length > 0) {
      orClauses.push(`customer_id.in.(${matchedCustomerIds.join(",")})`);
    }
    if (matchedSiteIds.length > 0) {
      orClauses.push(`site_id.in.(${matchedSiteIds.join(",")})`);
    }
    query = query.or(orClauses.join(","));
  }
  if (params.status) {
    query = query.eq("status_id", params.status);
  }
  if (params.category) {
    query = query.or(
      `category_1_id.eq.${params.category},category_2_id.eq.${params.category}`
    );
  }

  const { data: jobs, error } = await query;

  if (error) {
    return (
      <div className="text-destructive">
        Error loading jobs: {error.message}
      </div>
    );
  }

  // Client-side filters: phase, period, assigned staff.
  // Search stays scoped to the current tab — Active search excludes
  // completed/cancelled/invoice-sent (enforced in the query above); use the
  // All tab to look up old jobs. The implicit "My Jobs" staff default is
  // still dropped while searching so you can find teammates' jobs.
  let filteredJobs = jobs ?? [];
  const isSearching = !!params.q;

  // Belt-and-braces mirror of the query-level Active exclusion.
  if (isActiveView) {
    filteredJobs = filteredJobs.filter(
      (j: any) => !HIDDEN_STATUSES.includes(j.status?.name)
    );
  }

  if (params.phase) {
    filteredJobs = filteredJobs.filter((j: any) => j.status?.phase === params.phase);
  }

  // Staff filter — "all" sentinel means "show everyone", any other value
  // filters to that staff member. Skipped while searching unless the user
  // explicitly picked a staff member (params.staff present means deliberate).
  if (effectiveStaff && !isAllStaff && (!isSearching || params.staff)) {
    filteredJobs = filteredJobs.filter((j: any) =>
      j.job_staff?.some((js: any) => js.staff?.id === effectiveStaff)
    );
  }

  if (params.period && scheduleResult.data) {
    const scheduledJobIds = new Set(
      (scheduleResult.data as any[]).map((se: any) => se.job_id)
    );
    filteredJobs = filteredJobs.filter((j: any) => scheduledJobIds.has(j.id));
  }

  const statuses = statusesResult.data ?? [];
  const categories = categoriesResult.data ?? [];
  const staffList = staffResult.data ?? [];

  return (
    <div>
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl lg:text-3xl font-semibold tracking-tight">Jobs</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            <span className="font-medium text-foreground tabular-nums">{filteredJobs?.length ?? 0}</span> jobs
          </p>
        </div>
        <Link
          href="/jobs/new"
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-all hover:bg-primary/90 hover:shadow-md"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
          New Job
        </Link>
      </div>

      <JobFilters
        statuses={statuses}
        categories={categories}
        staff={staffList}
        currentUserId={currentUserId}
        staffDefaultFilter={staffDefaultFilter}
        defaultQuery={params.q}
        defaultPhase={params.phase}
        defaultStatus={params.status}
        defaultCategory={params.category}
        defaultPeriod={params.period}
        defaultStaff={effectiveStaff ?? undefined}
        defaultView={isActiveView ? "active" : "all"}
      />

      {/* ── Mobile cards ── (techs flicking through their list on a phone) */}
      <div className="lg:hidden mt-4 space-y-2">
        {filteredJobs?.length === 0 && (
          <div className="rounded-lg border border-dashed border-border bg-card/40 px-4 py-10 text-center text-sm text-muted-foreground">
            No jobs found.{" "}
            <Link href="/jobs/new" className="text-primary hover:underline">
              Create your first job
            </Link>
          </div>
        )}
        {filteredJobs?.map((job: any) => {
          const entries = (job.schedule_entries ?? []) as any[];
          const upcoming = entries
            .filter((e: any) => e.schedule_date >= todayISO)
            .sort((a: any, b: any) => a.schedule_date.localeCompare(b.schedule_date));
          const next = upcoming[0];
          const isToday = next?.schedule_date === todayISO;
          const scheduleLabel = next
            ? isToday
              ? `Today${next.start_time ? ` ${next.start_time.slice(0, 5)}` : ""}`
              : `${new Date(next.schedule_date + "T00:00:00").toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}${next.start_time ? ` ${next.start_time.slice(0, 5)}` : ""}`
            : null;
          return (
            <Link
              key={job.id}
              href={`/jobs/${job.id}`}
              className="block rounded-lg border border-border bg-card p-4 active:bg-accent/40 transition-colors"
            >
              <div className="flex items-start justify-between gap-3 mb-1">
                <span className="font-mono text-base font-semibold">{job.number}</span>
                {job.status && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{ backgroundColor: `${job.status.colour}20`, color: job.status.colour }}
                  >
                    <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: job.status.colour }} />
                    {job.status.name}
                  </span>
                )}
              </div>
              <p className="text-sm font-medium text-foreground truncate">
                {job.site?.name ?? job.customer?.name ?? "—"}
              </p>
              {(job.reference || job.description) && (
                <p className="mt-0.5 text-xs text-muted-foreground truncate">
                  {job.reference || job.description}
                </p>
              )}
              <div className="mt-2 flex items-center justify-between gap-2">
                {scheduleLabel ? (
                  <span className={`text-xs font-medium ${isToday ? "text-primary" : "text-muted-foreground"}`}>
                    {isToday ? "🟢" : "📅"} {scheduleLabel}
                  </span>
                ) : (
                  <span className="text-[10px] text-muted-foreground/70">Not scheduled</span>
                )}
                {job.job_staff && job.job_staff.length > 0 && (
                  <div className="flex -space-x-1">
                    {job.job_staff.slice(0, 3).map((js: any) => (
                      <span
                        key={js.staff?.id}
                        className="flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-medium text-white ring-2 ring-card"
                        style={{ backgroundColor: js.staff?.colour ?? "#3b82f6" }}
                      >
                        {js.staff?.initials}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Link>
          );
        })}
      </div>

      {/* ── Desktop table ── (unchanged from before) */}
      <div className="hidden lg:block surface-card mt-4 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border bg-muted/40">
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Job #
              </th>
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Site
              </th>
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hidden xl:table-cell">
                Reference
              </th>
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Status
              </th>
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground hidden xl:table-cell">
                Category
              </th>
              <th className="px-4 py-2.5 text-left text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Assigned
              </th>
              <th className="px-4 py-2.5 text-right text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Scheduled
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredJobs?.map((job: any) => (
              <tr
                key={job.id}
                className="border-b border-border last:border-0 transition-colors hover:bg-accent/40"
              >
                <td className="px-4 py-3">
                  <Link
                    href={`/jobs/${job.id}`}
                    className="font-mono font-medium text-foreground hover:text-primary transition-colors"
                  >
                    {job.number}
                  </Link>
                </td>
                <td className="px-4 py-3">
                  {job.site ? (
                    <Link
                      href={`/sites/${job.site.id}`}
                      className="font-medium text-foreground hover:text-primary transition-colors"
                    >
                      {job.site.name}
                    </Link>
                  ) : (
                    <Link
                      href={`/customers/${job.customer?.id}`}
                      className="font-medium text-foreground hover:text-primary transition-colors"
                    >
                      {job.customer?.name ?? "—"}
                    </Link>
                  )}
                </td>
                <td className="px-4 py-3 text-muted-foreground hidden xl:table-cell max-w-[200px] truncate">
                  {job.reference || job.description?.slice(0, 60) || "—"}
                </td>
                <td className="px-4 py-3">
                  {job.status && (
                    <span
                      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium"
                      style={{
                        backgroundColor: `${job.status.colour}20`,
                        color: job.status.colour,
                      }}
                    >
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: job.status.colour }}
                      />
                      {job.status.name}
                    </span>
                  )}
                </td>
                <td className="px-4 py-3 text-muted-foreground hidden xl:table-cell">
                  {job.category_1?.name ?? "—"}
                </td>
                <td className="px-4 py-3">
                  <div className="flex -space-x-1">
                    {job.job_staff?.map((js: any) => (
                      <span
                        key={js.staff?.id}
                        className="flex h-6 w-6 items-center justify-center rounded-full text-[10px] font-medium text-white ring-2 ring-card"
                        style={{ backgroundColor: js.staff?.colour ?? "#3b82f6" }}
                        title={js.staff?.display_name}
                      >
                        {js.staff?.initials}
                      </span>
                    ))}
                    {(!job.job_staff || job.job_staff.length === 0) && (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </div>
                </td>
                <td className="px-4 py-3 text-right text-muted-foreground">
                  {(() => {
                    const entries = (job.schedule_entries ?? []) as any[];
                    const upcoming = entries
                      .filter((e: any) => e.schedule_date >= todayISO)
                      .sort((a: any, b: any) => a.schedule_date.localeCompare(b.schedule_date));
                    const next = upcoming[0];
                    if (!next) {
                      const past = entries.sort((a: any, b: any) => b.schedule_date.localeCompare(a.schedule_date));
                      if (past[0]) return <span className="opacity-50">{new Date(past[0].schedule_date + "T00:00:00").toLocaleDateString("en-AU")}</span>;
                      return <span className="opacity-30">—</span>;
                    }
                    const isToday = next.schedule_date === todayISO;
                    return (
                      <span className={isToday ? "text-primary font-medium" : ""}>
                        {isToday ? "Today" : new Date(next.schedule_date + "T00:00:00").toLocaleDateString("en-AU")}
                        {next.start_time && <span className="ml-1 text-[10px]">{next.start_time.slice(0, 5)}</span>}
                      </span>
                    );
                  })()}
                </td>
              </tr>
            ))}
            {(!filteredJobs || filteredJobs.length === 0) && (
              <tr>
                <td
                  colSpan={7}
                  className="px-4 py-12 text-center text-muted-foreground"
                >
                  No jobs found.{" "}
                  <Link href="/jobs/new" className="text-primary hover:underline">
                    Create your first job
                  </Link>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
