-- Inventory bins + QR stock scanning (Sue, Sat 5 Dec 2026; docs/inventory-CONTEXT.md D10).
--
--   * every tracked item gets a short bin code (B-001…) printed as a QR label on the bin
--   * movements record where they came from (web page / phone scan / procurement trigger)
--   * new permission inventory.scan — take / return stock from the phone app
--   * stock_devices — paired-phone cookie for /stock, same shape as snap_devices

-- 1. Bin codes ---------------------------------------------------------------
create sequence if not exists public.inventory_bin_code_seq;

alter table public.inventory_items
  add column if not exists bin_code text;

update public.inventory_items
   set bin_code = 'B-' || lpad(nextval('public.inventory_bin_code_seq')::text, 3, '0')
 where bin_code is null
   and id in (select id from public.inventory_items where bin_code is null order by created_at);

alter table public.inventory_items
  alter column bin_code set default ('B-' || lpad(nextval('public.inventory_bin_code_seq')::text, 3, '0')),
  alter column bin_code set not null;

create unique index if not exists inventory_items_bin_code_key
  on public.inventory_items (upper(bin_code));

-- 2. Movement source ---------------------------------------------------------
alter table public.inventory_movements
  add column if not exists source text
  check (source is null or source in ('web', 'scan', 'procurement'));

-- 3. Permission --------------------------------------------------------------
insert into public.permission_flags (flag, area, label, description, sort_order)
values ('inventory.scan', 'Inventory', 'Scan stock in / out',
        'Use the Stock phone app: scan a bin QR to take parts for a job or put them back', 722)
on conflict (flag) do nothing;

insert into public.role_default_permissions (role, flag)
values ('admin', 'inventory.scan'), ('project_manager', 'inventory.scan'), ('field_staff', 'inventory.scan')
on conflict do nothing;

-- 4. Paired phones for /stock ------------------------------------------------
create table if not exists public.stock_devices (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid not null references public.staff(id) on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists stock_devices_staff_id_idx on public.stock_devices (staff_id);
alter table public.stock_devices enable row level security;
