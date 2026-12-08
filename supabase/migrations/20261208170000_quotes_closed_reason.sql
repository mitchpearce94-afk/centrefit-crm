-- Why a quote was closed without being accepted (declined / lost / superseded / expired).
-- Written by the Cortex API (POST /api/cortex/quotes/{ref}/status) and shown on the quote page.
-- Applied to production via the Supabase MCP on 8 Dec 2026.
alter table public.quotes add column if not exists closed_reason text;
comment on column public.quotes.closed_reason is 'Reason given when the quote was marked declined/lost/superseded/expired (Cortex API or CRM).';
