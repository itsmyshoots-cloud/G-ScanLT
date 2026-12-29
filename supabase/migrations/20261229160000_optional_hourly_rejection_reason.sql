-- Hourly rejection marking needs only a quantity. The reason is optional and is
-- stored as 'Not specified' when omitted. All other checks are unchanged.
create or replace function public.pm_save_standalone_rework(
  p_plan_id uuid, p_hour_index smallint, p_rejected_qty integer, p_reason text
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text; v_target integer; v_resolved integer;
  v_reason text := coalesce(nullif(btrim(p_reason), ''), 'Not specified');
begin
  if auth.uid() is null or not public.pm_has_tab('rework')
     or (public.pm_current_role() not in ('admin','supervisor','operator') and not public.pm_is_super_admin()) then
    raise exception 'You do not have permission to save hourly rework';
  end if;
  if p_rejected_qty is null or p_rejected_qty < 0 then raise exception 'Rejected quantity must be zero or greater'; end if;
  if p_rejected_qty > 0 and v_reason not in ('IQC Rejection','LQC Rejection','Not specified') then raise exception 'Unknown rejection reason'; end if;
  select p.status, t.planned_qty into v_status, v_target
  from public.pm_production_plans p join public.pm_plan_hour_targets t on t.plan_id = p.id and t.hour_index = p_hour_index
  where p.id = p_plan_id;
  if not found or v_status <> 'published' then raise exception 'Select a published production plan and valid scheduled hour'; end if;
  if p_rejected_qty > v_target then raise exception 'Rejected quantity cannot exceed the planned quantity for this hour'; end if;
  select count(*) filter (where status <> 'pending') into v_resolved
  from public.pm_rework_units where plan_id = p_plan_id and hour_index = p_hour_index and hourly_production_id is null;
  if p_rejected_qty < v_resolved then raise exception 'Rejected quantity cannot be reduced below resolved units'; end if;
  delete from public.pm_rework_units where plan_id = p_plan_id and hour_index = p_hour_index
    and hourly_production_id is null and status = 'pending' and unit_number > p_rejected_qty;
  insert into public.pm_rework_units(hourly_production_id, plan_id, hour_index, unit_number, original_reason, status)
  select null, p_plan_id, p_hour_index, n, v_reason, 'pending'
  from generate_series(1, p_rejected_qty) n
  where not exists (select 1 from public.pm_rework_units r where r.plan_id = p_plan_id and r.hour_index = p_hour_index
    and r.hourly_production_id is null and r.unit_number = n);
  return p_rejected_qty;
end;
$$;
