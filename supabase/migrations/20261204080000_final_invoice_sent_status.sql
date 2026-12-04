-- Final Invoice Sent (Mitchell, 4 Dec 2026): when the final invoice goes out
-- the job must NOT close. It parks at "Final Invoice Sent", stays on the
-- active board, and Sue completes it by hand once the handovers are done.
--
-- The legacy "Invoice Sent" status (hidden, 0 jobs on it) is renamed rather
-- than duplicated — same row, same sort position between Ready to Invoice
-- and Complete.

update public.statuses
   set name = 'Final Invoice Sent', colour = '#22d3ee'
 where name = 'Invoice Sent';

insert into public.statuses (name, phase, sort_order, colour)
select 'Final Invoice Sent', 'completion', 41, '#22d3ee'
 where not exists (select 1 from public.statuses where name = 'Final Invoice Sent');

-- Write-up gate: a job already at Final Invoice Sent is past the gate, so
-- Sue's move to Complete never re-checks Work Completed.
create or replace function public.jobs_writeup_gate() returns trigger
language plpgsql as $$
declare
  new_name text;
  old_name text;
begin
  if new.status_id is not distinct from old.status_id then
    return new;
  end if;
  select name into new_name from public.statuses where id = new.status_id;
  if new_name is null or new_name not in ('Ready to Invoice', 'Complete') then
    return new;
  end if;
  select name into old_name from public.statuses where id = old.status_id;
  if old_name is not null and old_name in ('Ready to Invoice', 'Invoice Sent', 'Final Invoice Sent', 'Complete') then
    return new; -- already past the gate (e.g. Final Invoice Sent -> Complete)
  end if;
  if not exists (
    select 1 from public.job_work_entries w
    where w.job_id = new.id and coalesce(btrim(w.content), '') <> ''
  ) then
    raise exception 'WRITEUP_REQUIRED: Work Completed is empty. Write the job up before moving it to %.', new_name
      using errcode = 'P0001', hint = 'Add a Work Completed entry (even one line), or use No Charge / Cancelled.';
  end if;
  return new;
end $$;

insert into public.notification_types (code, label, category, description, default_enabled, priority, sort_order) values
  ('job.final_invoice_sent', 'Final invoice sent', 'Jobs', 'The final invoice went out — handovers are what is left before the job is complete.', true, 'high', 105)
on conflict (code) do update
  set label = excluded.label, category = excluded.category, description = excluded.description, sort_order = excluded.sort_order;
