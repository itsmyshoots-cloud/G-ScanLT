-- Master cartons: products are scanned first, then the master carton QR links them.
-- Adds new objects only. Existing records, single-pack plans and pm_scan_target_serial are unchanged.
begin;

alter table public.pm_target_plans add column if not exists units_per_carton integer;
alter table public.pm_target_plans add column if not exists master_source_filename text;
alter table public.pm_target_plans drop constraint if exists pm_target_plans_units_per_carton_check;
alter table public.pm_target_plans add constraint pm_target_plans_units_per_carton_check
  check (units_per_carton is null or units_per_carton between 2 and 500);

create table if not exists public.pm_master_cartons (
  id uuid primary key default gen_random_uuid(),
  target_plan_id uuid not null references public.pm_target_plans(id) on delete cascade,
  serial_number text not null,
  production_plan_id uuid references public.pm_production_plans(id) on delete set null,
  packed_at timestamptz,
  packed_by uuid,
  created_at timestamptz not null default now()
);
create unique index if not exists pm_master_cartons_serial_idx on public.pm_master_cartons (upper(serial_number));
create index if not exists pm_master_cartons_plan_idx on public.pm_master_cartons (target_plan_id);

alter table public.pm_target_serials add column if not exists master_carton_id uuid
  references public.pm_master_cartons(id) on delete set null;
create index if not exists pm_target_serials_carton_idx on public.pm_target_serials (master_carton_id);
create index if not exists pm_target_serials_upper_serial_idx on public.pm_target_serials (upper(serial_number));

alter table public.pm_master_cartons enable row level security;
drop policy if exists pm_master_cartons_read on public.pm_master_cartons;
create policy pm_master_cartons_read on public.pm_master_cartons for select to authenticated
  using (pm_has_tab('targetPlans') or pm_has_tab('plans') or pm_has_tab('operator') or pm_has_tab('reports'));
drop policy if exists pm_master_cartons_insert on public.pm_master_cartons;
create policy pm_master_cartons_insert on public.pm_master_cartons for insert to authenticated
  with check (pm_current_role() in ('admin','supervisor') and (pm_has_tab('targetPlans') or pm_has_tab('plans'))
    and production_plan_id is null and packed_at is null);
revoke all on public.pm_master_cartons from anon, authenticated;
grant select, insert on public.pm_master_cartons to authenticated;

-- One serial can never be both a product and a master carton.
create or replace function public.pm_guard_carton_serial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_table_name = 'pm_master_cartons' then
    if exists (select 1 from public.pm_target_serials where upper(serial_number) = upper(new.serial_number)) then
      raise exception 'Serial % is already a product serial', new.serial_number;
    end if;
  elsif exists (select 1 from public.pm_master_cartons where upper(serial_number) = upper(new.serial_number)) then
    raise exception 'Serial % is already a master carton serial', new.serial_number;
  end if;
  return new;
end; $$;
drop trigger if exists pm_guard_carton_serial on public.pm_master_cartons;
create trigger pm_guard_carton_serial before insert on public.pm_master_cartons
  for each row execute function public.pm_guard_carton_serial();
drop trigger if exists pm_guard_product_serial on public.pm_target_serials;
create trigger pm_guard_product_serial before insert on public.pm_target_serials
  for each row execute function public.pm_guard_carton_serial();

-- Creates the plan, its products and its cartons together: all are saved, or none.
-- Runs with the caller's own permissions, so the normal access rules apply.
create or replace function public.pm_create_carton_target_plan(
  p_name text, p_brand text, p_product text, p_model text, p_units integer,
  p_product_file text, p_carton_file text, p_products text[], p_cartons text[]
) returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  if p_units is null or p_units not between 2 and 500 then raise exception 'Enter how many products go in one carton'; end if;
  if coalesce(cardinality(p_products),0) = 0 or coalesce(cardinality(p_cartons),0) = 0 then
    raise exception 'Both product and master carton serials are required'; end if;
  if cardinality(p_cartons) < ceil(cardinality(p_products)::numeric / p_units) then
    raise exception 'There are not enough master cartons for these products'; end if;
  insert into public.pm_target_plans(name, brand_name, product_name, model_number, source_filename, master_source_filename, units_per_carton, total_serials, created_by)
  values (p_name, p_brand, p_product, p_model, p_product_file, p_carton_file, p_units, cardinality(p_products), auth.uid())
  returning id into v_id;
  insert into public.pm_target_serials(target_plan_id, serial_number) select v_id, x from unnest(p_products) x;
  insert into public.pm_master_cartons(target_plan_id, serial_number) select v_id, x from unnest(p_cartons) x;
  return v_id;
end; $$;

-- One scan entry point for carton plans: recognises a product or a master carton by its serial.
-- An unfinished carton belongs to the target plan and line, so the next shift can finish it.
create or replace function public.pm_scan_packing(p_serial_number text, p_production_plan_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text := upper(btrim(p_serial_number));
  v_plan public.pm_production_plans%rowtype;
  v_carton public.pm_master_cartons%rowtype;
  v_serial public.pm_target_serials%rowtype;
  v_target uuid; v_units integer; v_is_carton boolean; v_open uuid[]; v_names text[]; v_result jsonb;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  if not pm_has_tab('operator') or not (pm_current_role() in ('operator','supervisor','admin') or pm_is_super_admin()) then
    raise exception 'Operator access required'; end if;
  select * into v_plan from public.pm_production_plans where id = p_production_plan_id;
  if not found or v_plan.status <> 'published' then raise exception 'Selected production plan is not published'; end if;

  select * into v_carton from public.pm_master_cartons where upper(serial_number) = v_code;
  v_is_carton := found;
  if v_is_carton then v_target := v_carton.target_plan_id;
  else
    select * into v_serial from public.pm_target_serials where upper(serial_number) = v_code;
    if not found then raise exception 'Serial number is not present in an imported Target Plan'; end if;
    v_target := v_serial.target_plan_id;
  end if;
  select units_per_carton into v_units from public.pm_target_plans where id = v_target;

  -- Single-pack products, repeats and serials from other plans follow the normal scan rules.
  if not v_is_carton and (v_units is null or v_serial.scanned_at is not null
      or v_serial.production_plan_id is distinct from p_production_plan_id) then
    return pm_scan_target_serial(p_serial_number, p_production_plan_id);
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_target::text || coalesce(v_plan.line, ''), 0));
  select coalesce(array_agg(x.id order by x.scanned_at, x.id), '{}') into v_open
    from (select s.id, s.scanned_at from public.pm_target_serials s
            join public.pm_production_plans p on p.id = s.production_plan_id
           where s.target_plan_id = v_target and s.scanned_at is not null and s.master_carton_id is null
             and p.line is not distinct from v_plan.line) x;

  if not v_is_carton then
    if cardinality(v_open) >= v_units then
      if not exists (select 1 from public.pm_master_cartons where target_plan_id = v_target and packed_at is null) then
        raise exception 'No master carton serials are left. Add a master carton PDF to the target plan.'; end if;
      raise exception 'Carton is full. Scan the master carton QR first.';
    end if;
    v_result := pm_scan_target_serial(p_serial_number, p_production_plan_id);
    v_open := v_open || v_serial.id;
  else
    select * into v_carton from public.pm_master_cartons where id = v_carton.id for update;
    if v_carton.packed_at is not null then raise exception 'Master carton already used'; end if;
    if not exists (select 1 from public.pm_target_serials where target_plan_id = v_target and production_plan_id = p_production_plan_id) then
      raise exception 'This master carton belongs to a different target plan'; end if;
    -- A short carton is accepted only when every product in the target plan has been scanned.
    if cardinality(v_open) = 0 or (cardinality(v_open) < v_units and exists (
        select 1 from public.pm_target_serials where target_plan_id = v_target and scanned_at is null)) then
      raise exception 'Only % of % products scanned for this carton', cardinality(v_open), v_units;
    end if;
    update public.pm_master_cartons set packed_at = now(), packed_by = auth.uid(), production_plan_id = p_production_plan_id
      where id = v_carton.id returning * into v_carton;
    update public.pm_target_serials set master_carton_id = v_carton.id where id = any (v_open[1:v_units]);
    select array_agg(serial_number order by scanned_at, id) into v_names from public.pm_target_serials where master_carton_id = v_carton.id;
    v_result := jsonb_build_object('serial_number', v_carton.serial_number, 'carton_id', v_carton.id, 'packed_at', v_carton.packed_at, 'products', to_jsonb(v_names));
    v_open := v_open[v_units + 1:];
  end if;
  select coalesce(array_agg(serial_number order by scanned_at, id), '{}') into v_names from public.pm_target_serials where id = any (v_open);
  return v_result || jsonb_build_object('kind', case when v_is_carton then 'carton' else 'product' end, 'units', v_units, 'open_serials', to_jsonb(v_names));
end; $$;

-- Removes the most recent master carton PDF, as long as none of its cartons are packed.
create or replace function public.pm_admin_delete_last_carton_batch(p_target_plan_id uuid, p_created_from timestamptz, p_expected_count integer)
returns integer language plpgsql security definer set search_path = public as $$
declare v_total integer; v_used integer;
begin
  if auth.uid() is null or pm_is_super_admin() is not true then raise exception 'Super administrator access required'; end if;
  perform 1 from public.pm_master_cartons where target_plan_id = p_target_plan_id and created_at >= p_created_from for update;
  select count(*), count(*) filter (where packed_at is not null) into v_total, v_used
    from public.pm_master_cartons where target_plan_id = p_target_plan_id and created_at >= p_created_from;
  if v_total = 0 or v_total is distinct from p_expected_count then raise exception 'The carton list has changed. Refresh the page and try again.'; end if;
  if v_used > 0 then raise exception '% cartons from this PDF are already packed, so it cannot be deleted.', v_used; end if;
  delete from public.pm_master_cartons where target_plan_id = p_target_plan_id and created_at >= p_created_from;
  update public.pm_target_plans set updated_at = now(),
    master_source_filename = case when position(';' in master_source_filename) > 0 then regexp_replace(master_source_filename, ';[^;]*$', '') end
    where id = p_target_plan_id;
  return v_total;
end; $$;

revoke all on function public.pm_create_carton_target_plan(text,text,text,text,integer,text,text,text[],text[]) from public, anon;
revoke all on function public.pm_scan_packing(text,uuid) from public, anon;
revoke all on function public.pm_admin_delete_last_carton_batch(uuid,timestamptz,integer) from public, anon;
revoke all on function public.pm_guard_carton_serial() from public, anon, authenticated;
grant execute on function public.pm_create_carton_target_plan(text,text,text,text,integer,text,text,text[],text[]) to authenticated;
grant execute on function public.pm_scan_packing(text,uuid) to authenticated;
grant execute on function public.pm_admin_delete_last_carton_batch(uuid,timestamptz,integer) to authenticated;

commit;
notify pgrst, 'reload schema';
