-- Lets an Admin fill in or correct the hours of a closed production plan that has no QR scans.
-- All hours are saved together, and the shortage summary of the closed shift is brought up to date.
-- Safe to run more than once. It changes no existing data.
create or replace function public.pm_save_closed_plan_hours(p_plan_id uuid, p_hours jsonb)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare v_item jsonb; v_hour smallint; v_actual integer; v_planned integer; v_count integer := 0;
begin
  if auth.uid() is null or not (public.pm_is_super_admin() or public.pm_current_role() = 'admin') then
    raise exception 'Only an Admin or Super Admin can change the hours of a closed plan';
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
