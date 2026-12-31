-- Rework entry per hour.
--  * Hours can be entered while the plan runs and after its shift is closed.
--  * Every hour must be saved, also with 0. When all hours are saved, the rework entry of the plan is closed.
--  * A saved hour, and the hourly quantity of a closed plan, can be changed by a Super Admin only.
-- Safe to run more than once. It changes no existing records.
create table if not exists public.pm_rework_hours (
  plan_id uuid not null references public.pm_production_plans(id) on delete cascade,
  hour_index smallint not null,
  rejected_qty integer not null check (rejected_qty >= 0),
  saved_by uuid,
  saved_at timestamptz not null default now(),
  primary key (plan_id, hour_index)
);
alter table public.pm_rework_hours enable row level security;
drop policy if exists pm_rework_hours_read on public.pm_rework_hours;
create policy pm_rework_hours_read on public.pm_rework_hours for select to authenticated
  using (public.pm_is_super_admin() or public.pm_has_tab('rework'));
revoke all on public.pm_rework_hours from anon, authenticated;
grant select on public.pm_rework_hours to authenticated;

create or replace function public.pm_save_rework_hours(p_plan_id uuid, p_hours jsonb)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_item jsonb; v_hour smallint; v_qty integer; v_target integer; v_resolved integer; v_status text; v_super boolean := coalesce(public.pm_is_super_admin(), false);
begin
  if auth.uid() is null or not (v_super or (coalesce(public.pm_has_tab('rework'), false) and coalesce(public.pm_current_role(), '') in ('admin','supervisor','operator'))) then
    raise exception 'You do not have permission to save hourly rework';
  end if;
  select status into v_status from public.pm_production_plans where id = p_plan_id for update;
  if not found or v_status not in ('published','completed') then raise exception 'Select a published or completed production plan'; end if;
  if jsonb_typeof(p_hours) is distinct from 'array' or jsonb_array_length(p_hours) = 0 then raise exception 'No hours were given'; end if;
  for v_item in select value from jsonb_array_elements(p_hours) loop
    v_hour := (v_item->>'hour_index')::smallint;
    v_qty := (v_item->>'rejected_qty')::integer;
    select planned_qty into v_target from public.pm_plan_hour_targets where plan_id = p_plan_id and hour_index = v_hour;
    if not found then raise exception 'Hour % does not belong to this plan', v_hour + 1; end if;
    if v_qty is null or v_qty < 0 then raise exception 'Enter the rejected quantity for hour %, or 0', v_hour + 1; end if;
    if v_qty > v_target then raise exception 'Rejected quantity cannot exceed the planned quantity for hour %', v_hour + 1; end if;
    if not v_super and exists (select 1 from public.pm_rework_hours where plan_id = p_plan_id and hour_index = v_hour) then
      raise exception 'Hour % is already saved. Only the Super Admin can change it', v_hour + 1;
    end if;
    select count(*) into v_resolved from public.pm_rework_units
      where plan_id = p_plan_id and hour_index = v_hour and hourly_production_id is null and status <> 'pending';
    if v_qty < v_resolved then raise exception 'Hour %: the quantity cannot be below % units that are already resolved', v_hour + 1, v_resolved; end if;
    -- Remove surplus pending units, highest number first, then add what is missing.
    delete from public.pm_rework_units where id in (
      select id from public.pm_rework_units where plan_id = p_plan_id and hour_index = v_hour and hourly_production_id is null and status = 'pending'
      order by unit_number desc
      limit greatest(0, (select count(*) from public.pm_rework_units where plan_id = p_plan_id and hour_index = v_hour and hourly_production_id is null) - v_qty));
    insert into public.pm_rework_units(hourly_production_id, plan_id, hour_index, unit_number, original_reason, status)
    select null, p_plan_id, v_hour, n, 'Not specified', 'pending'
    from generate_series(1, v_qty * 2) n
    where not exists (select 1 from public.pm_rework_units r where r.plan_id = p_plan_id and r.hour_index = v_hour and r.hourly_production_id is null and r.unit_number = n)
    order by n
    limit greatest(0, v_qty - (select count(*) from public.pm_rework_units where plan_id = p_plan_id and hour_index = v_hour and hourly_production_id is null));
    insert into public.pm_rework_hours(plan_id, hour_index, rejected_qty, saved_by) values (p_plan_id, v_hour, v_qty, auth.uid())
    on conflict (plan_id, hour_index) do update set rejected_qty = excluded.rejected_qty, saved_by = excluded.saved_by, saved_at = now();
  end loop;
  return (select count(*) from public.pm_plan_hour_targets t where t.plan_id = p_plan_id
    and not exists (select 1 from public.pm_rework_hours h where h.plan_id = t.plan_id and h.hour_index = t.hour_index));
end;
$$;
revoke all on function public.pm_save_rework_hours(uuid, jsonb) from public, anon;
grant execute on function public.pm_save_rework_hours(uuid, jsonb) to authenticated;

-- A saved hour stays locked whichever screen or older app version the change comes from.
create or replace function public.pm_lock_rework_hour()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_row public.pm_rework_units;
begin
  if tg_op = 'DELETE' then v_row := old; else v_row := new; end if;
  if auth.uid() is not null and v_row.hourly_production_id is null and not coalesce(public.pm_is_super_admin(), false)
     and exists (select 1 from public.pm_rework_hours where plan_id = v_row.plan_id and hour_index = v_row.hour_index) then
    raise exception 'Hour % is already saved. Only the Super Admin can change it', v_row.hour_index + 1;
  end if;
  return v_row;
end;
$$;
drop trigger if exists pm_lock_rework_hour on public.pm_rework_units;
create trigger pm_lock_rework_hour before insert or delete on public.pm_rework_units
for each row execute function public.pm_lock_rework_hour();

create or replace function public.pm_save_closed_plan_hours(p_plan_id uuid, p_hours jsonb)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_item jsonb; v_hour smallint; v_actual integer; v_planned integer; v_count integer := 0;
begin
  if auth.uid() is null or not coalesce(public.pm_is_super_admin(), false) then
    raise exception 'Only the Super Admin can change the hours of a closed plan';
  end if;
  perform 1 from public.pm_production_plans where id = p_plan_id and status = 'completed' for update;
  if not found then raise exception 'This production plan is not closed'; end if;
  if exists (select 1 from public.pm_target_serials where production_plan_id = p_plan_id and scanned_at is not null) then
    raise exception 'This plan was scanned, so its quantity comes from the QR scans';
  end if;
  if jsonb_typeof(p_hours) is distinct from 'array' or jsonb_array_length(p_hours) = 0 then raise exception 'No hours were given'; end if;
  for v_item in select value from jsonb_array_elements(p_hours) loop
    v_hour := (v_item->>'hour_index')::smallint;
    v_actual := (v_item->>'actual_qty')::integer;
    select planned_qty into v_planned from public.pm_plan_hour_targets where plan_id = p_plan_id and hour_index = v_hour;
    if not found then raise exception 'Hour % does not belong to this plan', v_hour + 1; end if;
    if v_actual is null or v_actual < 0 then raise exception 'Enter the actual quantity for hour %', v_hour + 1; end if;

    update public.pm_hourly_production
       set actual_qty = v_actual, serial_start = nullif(btrim(v_item->>'serial_start'), ''), serial_end = nullif(btrim(v_item->>'serial_end'), '')
     where plan_id = p_plan_id and hour_index = v_hour;
    if not found then
      insert into public.pm_hourly_production(plan_id, hour_index, actual_qty, rejected_qty, serial_start, serial_end, remarks, missing_serial_qty, serial_exceptions, recorded_by)
      values (p_plan_id, v_hour, v_actual, 0, nullif(btrim(v_item->>'serial_start'), ''), nullif(btrim(v_item->>'serial_end'), ''), 'Entered after the shift was closed', 0, '[]'::jsonb, auth.uid());
    end if;

    update public.pm_shift_close_details
       set actual_qty = v_actual,
           shortage_qty = greatest(0, v_planned - v_actual),
           shortage_remark = coalesce(nullif(btrim(shortage_remark), ''), 'Corrected after the shift was closed')
     where plan_id = p_plan_id and hour_index = v_hour;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;
revoke all on function public.pm_save_closed_plan_hours(uuid, jsonb) from public, anon;
grant execute on function public.pm_save_closed_plan_hours(uuid, jsonb) to authenticated;
notify pgrst, 'reload schema';
