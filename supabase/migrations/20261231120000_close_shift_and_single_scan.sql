-- G-ScanLT: 1. closing a shift uses the QR scans of each hour, not only hand-typed hourly figures
--           2. single packs: any unused label of the same Target Plan is accepted, as master cartons already are
--           3. new plans take serials in label order
-- Installing this changes no plan, no scan and no serial.
begin;

-- Units made in each scheduled hour. A scan in a break or after the shift counts in the hour before it,
-- and a scan before the shift counts in the first hour, exactly as on the screens.
create or replace function public.pm_plan_hour_actuals(p_plan_id uuid)
returns table(hour_index integer, actual integer) language sql stable security definer set search_path = public as $$
  with p as (select plan_date, start_time from public.pm_production_plans where id = p_plan_id),
  l as (select h.*, btrim((regexp_split_to_array(coalesce(h.hour_label, ''), '[–-]'))[1]) as begins from public.pm_plan_hour_targets h where h.plan_id = p_plan_id),
  t as (select h.hour_index::integer as hour_index, coalesce(
      case when h.begins ~* '^\d{1,2}:\d{2}(:\d{2})?\s*([ap]m)?$' then extract(epoch from h.begins::time)::integer / 60 end,
      extract(epoch from p.start_time)::integer / 60 + h.hour_index * 60) as m
    from l h cross join p),
  w as (select t.*, case when m < lag(m) over (order by t.hour_index) then 1 else 0 end as wrapped from t),
  s as (select w.hour_index, m + 1440 * sum(wrapped) over (order by w.hour_index) as starts from w),
  scans as (select extract(epoch from (x.scanned_at at time zone 'Asia/Kolkata') - p.plan_date::timestamp) / 60 as at
    from public.pm_target_serials x cross join p where x.production_plan_id = p_plan_id and x.scanned_at is not null),
  counted as (select coalesce((select max(s.hour_index) from s where s.starts <= scans.at), (select min(s.hour_index) from s)) as h, count(*)::integer as n from scans group by 1),
  typed as (select e.hour_index as h, max(e.actual_qty)::integer as n from public.pm_hourly_production e where e.plan_id = p_plan_id group by 1)
  select t.hour_index, coalesce(case when exists (select 1 from scans) then (select n from counted where h = t.hour_index) else (select n from typed where h = t.hour_index) end, 0) from t;
$$;
revoke all on function public.pm_plan_hour_actuals(uuid) from public, anon, authenticated;

do $$
declare d text; n text;
begin
  -- Closing review
  d := pg_get_functiondef('public.pm_close_plan_with_review(uuid,jsonb,text)'::regprocedure);
  if position('pm_plan_hour_actuals' in d) = 0 then
    n := regexp_replace(d, 'select\s+coalesce\(max\(actual_qty\),\s*0\)\s+into\s+v_actual\s+from\s+public\.pm_hourly_production\s+where\s+plan_id\s*=\s*p_plan_id\s+and\s+hour_index\s*=\s*v_idx\s*;',
      'select coalesce(max(a.actual),0) into v_actual from public.pm_plan_hour_actuals(p_plan_id) a where a.hour_index=v_idx;
    if v_actual>=v_planned then v_item := v_item || jsonb_build_object(''shortage_remark'',''''); end if;', 'i');
    if n = d then raise exception 'The close-shift function looks different from expected. Nothing was changed.'; end if;
    execute n;
  end if;
  -- Serials in label order
  d := pg_get_functiondef('public.pm_allocate_target_serials(uuid,uuid,integer)'::regprocedure);
  if position('length(serial_number)' in d) = 0 then
    n := regexp_replace(d, 'order\s+by\s+created_at\s*,\s*id', 'order by created_at,length(serial_number),serial_number', 'i');
    if n = d then raise exception 'The allocation function looks different from expected. Nothing was changed.'; end if;
    execute n;
  end if;
  d := pg_get_functiondef('public.pm_match_plan_serials(uuid,uuid)'::regprocedure);
  if position('length(serial_number)' in d) = 0 then
    n := replace(replace(d, 'order by created_at, id for update', 'order by created_at, length(serial_number), serial_number for update'),
      'order by created_at desc, id desc limit', 'order by created_at desc, length(serial_number) desc, serial_number desc limit');
    if n = d then raise exception 'The serial matching function looks different from expected. Nothing was changed.'; end if;
    execute n;
  end if;
end $$;

-- One product scan. Serials are set aside for a plan as a quantity, so when another unused label of the same
-- Target Plan is scanned, it is exchanged: this plan keeps its quantity and no other plan loses any.
create or replace function public.pm_scan_target_serial(p_serial_number text, p_production_plan_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_serial public.pm_target_serials%rowtype; v_status text; v_target public.pm_target_plans%rowtype; v_spare uuid;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  if not pm_has_tab('operator') or not (pm_current_role() in ('operator','supervisor','admin') or pm_is_super_admin()) then
    raise exception 'Operator access required'; end if;
  select status into v_status from public.pm_production_plans where id = p_production_plan_id;
  if not found or v_status <> 'published' then raise exception 'Selected production plan is not published'; end if;
  select * into v_serial from public.pm_target_serials where upper(serial_number) = upper(btrim(p_serial_number));
  if not found then raise exception 'Serial number is not present in an imported Target Plan'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_serial.target_plan_id::text, 0));
  select * into v_serial from public.pm_target_serials where id = v_serial.id for update;
  if v_serial.scanned_at is not null then raise exception 'Duplicate scan: this serial number has already been recorded'; end if;
  select * into v_target from public.pm_target_plans where id = v_serial.target_plan_id;
  if now() >= v_target.created_at + interval '2 months' then
    raise exception 'Target Plan expired: this unscanned serial is outdated. Upload replacement QR serials to the Target Plan.'; end if;
  if v_serial.production_plan_id is distinct from p_production_plan_id then
    if v_target.units_per_carton is not null then raise exception 'Serial number is not allocated to this Daily Production Plan'; end if;
    if not exists (select 1 from public.pm_target_serials where production_plan_id = p_production_plan_id and target_plan_id = v_serial.target_plan_id) then
      raise exception 'This serial number belongs to a different Target Plan'; end if;
    select id into v_spare from public.pm_target_serials where production_plan_id = p_production_plan_id and target_plan_id = v_serial.target_plan_id and scanned_at is null
      order by length(serial_number) desc, serial_number desc limit 1 for update;
    if v_spare is null then raise exception 'The planned quantity of this production plan is already complete'; end if;
    update public.pm_target_serials set production_plan_id = v_serial.production_plan_id where id = v_spare;
  end if;
  update public.pm_target_serials set production_plan_id = p_production_plan_id, scanned_at = now(), scanned_by = auth.uid() where id = v_serial.id returning * into v_serial;
  return jsonb_build_object('success', true, 'serial_number', v_serial.serial_number, 'scanned_at', v_serial.scanned_at, 'production_plan_id', v_serial.production_plan_id);
end; $$;
revoke all on function public.pm_scan_target_serial(text,uuid) from public, anon;
grant execute on function public.pm_scan_target_serial(text,uuid) to authenticated;
commit;
notify pgrst, 'reload schema';
select 'Done: shifts close from QR scans, and any unused label of the same target plan can be scanned' as result;
