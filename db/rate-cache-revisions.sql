-- Deploy only in the Dash market-dashboard database, before deploying the JS.
-- No existing observations are mutated. No scheduled jobs or extensions needed.
begin;

create table if not exists public.dash_rate_cache_revisions (
  dataset text primary key check (dataset in ('nibor', 'stibor', 'swaps')),
  revision uuid not null default gen_random_uuid()
);
alter table public.dash_rate_cache_revisions enable row level security;
revoke all on table public.dash_rate_cache_revisions from public, anon, authenticated, service_role;
grant select on table public.dash_rate_cache_revisions to service_role;
insert into public.dash_rate_cache_revisions (dataset)
values ('nibor'), ('stibor'), ('swaps')
on conflict (dataset) do nothing;

-- No externally callable privileged function in an API-exposed schema.
create schema if not exists dash_cache_private;
revoke all on schema dash_cache_private from public, anon, authenticated, service_role;
create or replace function dash_cache_private.bump_rate_cache_revision()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected text[];
  group_name text;
begin
  if tg_op = 'TRUNCATE' then
    affected := array['nibor','stibor','swaps'];
  elsif tg_op = 'UPDATE' then
    -- Include old AND new keys: a moved observation invalidates both datasets.
    select array_agg(distinct metric_key) into affected
      from (select metric_key from old_rows union select metric_key from new_rows) x;
  else
    select array_agg(distinct metric_key) into affected from old_rows;
  end if;

  -- Update at most three rows per statement, always in the same lock order.
  -- Ordinary INSERTs are intentionally excluded; created_at handles them.
  foreach group_name in array array['nibor','stibor','swaps'] loop
    if (tg_op = 'TRUNCATE')
      or (group_name = 'nibor' and 'nibor_3m' = any(affected))
      or (group_name = 'stibor' and 'stibor_3m' = any(affected))
      or (group_name = 'swaps' and affected && array[
        'swap_nok_3y','swap_nok_5y','swap_nok_10y',
        'swap_sek_3y','swap_sek_5y','swap_sek_10y']) then
      update public.dash_rate_cache_revisions
        set revision = gen_random_uuid()
        where dataset = group_name;
      if not found then raise exception 'Missing Dash cache revision: %', group_name; end if;
    end if;
  end loop;
  return null;
end;
$$;
revoke all on function dash_cache_private.bump_rate_cache_revision() from public, anon, authenticated, service_role;

drop trigger if exists dash_rate_cache_update on public.market_metrics;
create trigger dash_rate_cache_update after update on public.market_metrics
referencing old table as old_rows new table as new_rows
for each statement execute function dash_cache_private.bump_rate_cache_revision();

drop trigger if exists dash_rate_cache_delete on public.market_metrics;
create trigger dash_rate_cache_delete after delete on public.market_metrics
referencing old table as old_rows
for each statement execute function dash_cache_private.bump_rate_cache_revision();

drop trigger if exists dash_rate_cache_truncate on public.market_metrics;
create trigger dash_rate_cache_truncate after truncate on public.market_metrics
for each statement execute function dash_cache_private.bump_rate_cache_revision();
commit;
