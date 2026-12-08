-- Audit trail for the generic Cortex DB endpoint (POST /api/cortex/db) — every write Mark's Cortex
-- makes outside the purpose-built routes lands here (Mitchell, 8 Dec 2026: "make it so he can do
-- whatever he wants with it"). Applied to production via the Supabase MCP on 8 Dec 2026.
create table if not exists public.cortex_api_log (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  actor text not null default 'mark',
  op text not null,
  "table" text not null,
  match jsonb,
  payload jsonb,
  row_count int,
  ok boolean not null default true,
  error text
);
create index if not exists cortex_api_log_at_idx on public.cortex_api_log (at desc);
alter table public.cortex_api_log enable row level security;
-- Service role only (the API uses the service key); admins can read it in the CRM later.
create policy "cortex_api_log admin read" on public.cortex_api_log for select
  using (exists (select 1 from public.staff s where s.id = auth.uid() and s.role = 'admin'));
