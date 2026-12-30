-- G-ScanLT: faster loading and scanning, live counts, target plan delete, overtime with QR serials,
-- and master carton scanning: one carton QR counts every product inside.
-- No production records are changed or removed by installing this. Safe to run more than once.
begin;

-- 1. Access rules keep the same meaning, but are checked once per request instead of once per row.
do $$
declare r record; q text; c text;
  pat constant text := '(?<!SELECT )(?<!\.)((?:public\.)?(?:pm_has_tab\(''[A-Za-z]+''::text\)|pm_is_super_admin\(\)|pm_current_role\(\))|auth\.uid\(\))';
begin
  for r in select * from pg_policies where schemaname = 'public' and tablename like 'pm\_%'
            and (cmd in ('SELECT','ALL') or (tablename = 'pm_target_serials' and cmd = 'INSERT')) loop
    q := regexp_replace(r.qual, pat, '(SELECT \1)', 'g');
    c := regexp_replace(r.with_check, pat, '(SELECT \1)', 'g');
    if q is distinct from r.qual or c is distinct from r.with_check then
      execute format('alter policy %I on public.%I', r.policyname, r.tablename)
        || coalesce(' using (' || q || ')', '') || coalesce(' with check (' || c || ')', '');
    end if;
  end loop;
end $$;

create index if not exists pm_target_serials_upper_serial_idx on public.pm_target_serials (upper(serial_number));
create index if not exists pm_target_serials_scanned_plan_idx on public.pm_target_serials (production_plan_id) where scanned_at is not null;

-- 2. Same scan rules as before. It now finds the serial through the index instead of reading every serial.
create or replace function public.pm_scan_target_serial(p_serial_number text, p_production_plan_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_serial public.pm_target_serials%rowtype;
  v_status text;
  v_target_created_at timestamptz;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  if not pm_has_tab('operator') or not (pm_current_role() in ('operator','supervisor','admin') or pm_is_super_admin()) then
    raise exception 'Operator access required'; end if;
  select status into v_status from public.pm_production_plans where id = p_production_plan_id;
  if not found or v_status <> 'published' then raise exception 'Selected production plan is not published'; end if;
  select * into v_serial from public.pm_target_serials where upper(serial_number) = upper(btrim(p_serial_number)) for update;
  if not found then raise exception 'Serial number is not present in an imported Target Plan'; end if;
  select created_at into v_target_created_at from public.pm_target_plans where id = v_serial.target_plan_id;
  if v_serial.scanned_at is null and now() >= v_target_created_at + interval '2 months' then
    raise exception 'Target Plan expired: this unscanned serial is outdated. Upload replacement QR serials to the Target Plan.';
  end if;
  if v_serial.production_plan_id is distinct from p_production_plan_id then raise exception 'Serial number is not allocated to this Daily Production Plan'; end if;
  if v_serial.scanned_at is not null then raise exception 'Duplicate scan: this serial number has already been recorded'; end if;
  update public.pm_target_serials set scanned_at = now(), scanned_by = auth.uid() where id = v_serial.id returning * into v_serial;
  return jsonb_build_object('success', true, 'serial_number', v_serial.serial_number, 'scanned_at', v_serial.scanned_at, 'production_plan_id', v_serial.production_plan_id);
end; $$;

-- 3. Small summaries, so screens no longer download every serial number.
-- Scans per plan in five-minute groups: [plan, time, count, first serial, last serial].
create or replace function public.pm_live_counts(p_plan_ids uuid[] default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or not (pm_is_super_admin() or pm_has_tab('overview') or pm_has_tab('plans') or pm_has_tab('targetPlans')
      or pm_has_tab('operator') or pm_has_tab('reports') or pm_has_tab('rework')) then
    raise exception 'Access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_array(production_plan_id, slot, n, first_serial, last_serial)), '[]'::jsonb) from (
    select production_plan_id, floor(extract(epoch from scanned_at) / 300)::bigint * 300 as slot, count(*) as n,
      (array_agg(serial_number order by length(serial_number), serial_number))[1] as first_serial,
      (array_agg(serial_number order by length(serial_number) desc, serial_number desc))[1] as last_serial
    from public.pm_target_serials
    where scanned_at is not null and production_plan_id is not null
      and (p_plan_ids is null or production_plan_id = any (p_plan_ids))
    group by 1, 2) x);
end; $$;

create or replace function public.pm_target_plan_counts()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or not (pm_is_super_admin() or pm_has_tab('targetPlans') or pm_has_tab('plans') or pm_has_tab('operator') or pm_has_tab('reports')) then
    raise exception 'Access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_array(target_plan_id, production_plan_id, n, scanned)), '[]'::jsonb) from (
    select target_plan_id, production_plan_id, count(*) as n, count(scanned_at) as scanned
    from public.pm_target_serials group by 1, 2) x);
end; $$;

-- 4. Delete a target plan together with its scan history. Super administrator only.
create or replace function public.pm_admin_delete_target_plan_with_scans(p_id uuid, p_expected_scanned integer)
returns integer language plpgsql security definer set search_path = public as $$
declare v_scanned integer; v_waiting integer;
begin
  if auth.uid() is null or pm_is_super_admin() is not true then raise exception 'Super administrator access required'; end if;
  perform 1 from public.pm_target_plans where id = p_id for update;
  if not found then raise exception 'Target Plan not found'; end if;
  perform 1 from public.pm_target_serials where target_plan_id = p_id for update;
  select count(scanned_at), count(*) filter (where production_plan_id is not null and scanned_at is null)
    into v_scanned, v_waiting from public.pm_target_serials where target_plan_id = p_id;
  if v_waiting > 0 then raise exception '% serials are still allocated to a production plan. Close or delete that production plan first.', v_waiting; end if;
  if v_scanned is distinct from p_expected_scanned then raise exception 'More units were scanned meanwhile. Nothing was deleted. Refresh and try again.'; end if;
  delete from public.pm_target_plans where id = p_id;
  return v_scanned;
end; $$;

-- 5. Keep the QR serials of a production plan equal to its planned quantity, overtime included.
create or replace function public.pm_match_plan_serials(p_plan_id uuid, p_target_plan_id uuid)
returns integer language plpgsql security definer set search_path = public as $$
declare v_need integer; v_has integer; v_done integer; v_name text;
begin
  perform 1 from public.pm_production_plans where id = p_plan_id for update;
  if not found then raise exception 'Production plan not found'; end if;
  if exists (select 1 from public.pm_target_serials where production_plan_id = p_plan_id and target_plan_id <> p_target_plan_id and scanned_at is not null) then
    raise exception 'Units of this plan are already scanned from another Target Plan, so its Target Plan cannot be changed.'; end if;
  update public.pm_target_serials set production_plan_id = null
    where production_plan_id = p_plan_id and target_plan_id <> p_target_plan_id and scanned_at is null;
  select coalesce(sum(planned_qty), 0) into v_need from public.pm_plan_hour_targets where plan_id = p_plan_id;
  select count(*) into v_has from public.pm_target_serials where production_plan_id = p_plan_id;
  if v_has < v_need then
    update public.pm_target_serials s set production_plan_id = p_plan_id from (
      select id from public.pm_target_serials where target_plan_id = p_target_plan_id and production_plan_id is null and scanned_at is null
      order by created_at, id for update skip locked limit v_need - v_has) x where s.id = x.id;
    get diagnostics v_done = row_count;
    if v_done < v_need - v_has then
      select name into v_name from public.pm_target_plans where id = p_target_plan_id;
      raise exception '% needs % more QR serials, but only % are available. Add another QR PDF first. Nothing was saved.', v_name, v_need - v_has, v_done;
    end if;
  elsif v_has > v_need then
    update public.pm_target_serials s set production_plan_id = null from (
      select id from public.pm_target_serials where production_plan_id = p_plan_id and scanned_at is null
      order by created_at desc, id desc limit v_has - v_need for update) x where s.id = x.id;
  end if;
  return v_need;
end; $$;

create or replace function public.pm_sync_plan_serials(p_plan_id uuid, p_target_plan_id uuid)
returns integer language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not (pm_is_super_admin() or (pm_current_role() in ('admin','supervisor') and pm_has_tab('plans'))) then
    raise exception 'Production Plans permission is required'; end if;
  return pm_match_plan_serials(p_plan_id, p_target_plan_id);
end; $$;

-- Overtime is saved by the existing function with its existing rules. The serials change with it, or nothing is saved.
create or replace function public.pm_save_overtime_with_serials(
  p_plan_id uuid, p_start_time time, p_end_time time, p_retained_manpower integer, p_break_times jsonb, p_hour_labels jsonb, p_action text
) returns integer language plpgsql security definer set search_path = public as $$
declare v_target uuid;
begin
  perform pm_save_plan_overtime(p_plan_id => p_plan_id, p_start_time => p_start_time, p_end_time => p_end_time,
    p_retained_manpower => p_retained_manpower, p_break_times => p_break_times, p_hour_labels => p_hour_labels, p_action => p_action);
  select target_plan_id into v_target from public.pm_target_serials where production_plan_id = p_plan_id
    group by 1 order by count(scanned_at) desc, count(*) desc limit 1;
  if v_target is null then return 0; end if;
  return pm_match_plan_serials(p_plan_id, v_target);
end; $$;

-- 6. Master cartons: only the carton QR is scanned, and all its products are counted together.
-- Labels are printed as carton, its products, next carton, its products. So the products of a carton are
-- the serials between its own number and the next carton. Separately numbered cartons are matched in order.
create or replace function public.pm_scan_carton(p_serial_number text, p_production_plan_id uuid, p_label_count integer default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_code text := upper(btrim(p_serial_number));
  v_plan public.pm_production_plans%rowtype;
  v_carton public.pm_master_cartons%rowtype;
  v_target public.pm_target_plans%rowtype;
  v_next text; v_ids uuid[]; v_names text[]; v_mixed boolean; v_cartons integer; v_products integer; v_rank integer; v_left integer; v_new integer; r record;
begin
  if auth.uid() is null then raise exception 'Sign in required'; end if;
  if not pm_has_tab('operator') or not (pm_current_role() in ('operator','supervisor','admin') or pm_is_super_admin()) then
    raise exception 'Operator access required'; end if;
  select * into v_plan from public.pm_production_plans where id = p_production_plan_id;
  if not found or v_plan.status <> 'published' then raise exception 'Selected production plan is not published'; end if;
  select * into v_carton from public.pm_master_cartons where upper(serial_number) = v_code;
  if not found then
    if exists (select 1 from public.pm_target_serials where upper(serial_number) = v_code) then raise exception 'This is a product QR. Scan only the master carton QR.'; end if;
    raise exception 'Serial number is not present in an imported Target Plan';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_carton.target_plan_id::text, 0));
  select * into v_carton from public.pm_master_cartons where id = v_carton.id for update;
  if v_carton.packed_at is not null then raise exception 'Master carton already used'; end if;
  select * into v_target from public.pm_target_plans where id = v_carton.target_plan_id;
  if not exists (select 1 from public.pm_target_serials where target_plan_id = v_target.id and production_plan_id = p_production_plan_id) then
    raise exception 'This master carton belongs to a different target plan'; end if;
  if now() >= v_target.created_at + interval '2 months' then raise exception 'Target Plan expired: its unscanned serials are outdated.'; end if;

  select count(*) into v_cartons from public.pm_master_cartons where target_plan_id = v_target.id;
  select count(*) into v_products from public.pm_target_serials where target_plan_id = v_target.id;
  select upper(serial_number) into v_next from public.pm_master_cartons where target_plan_id = v_target.id
    and (length(serial_number), upper(serial_number)) > (length(v_code), v_code) order by length(serial_number), upper(serial_number) limit 1;
  select exists (select 1 from public.pm_target_serials s where s.target_plan_id = v_target.id
      and (length(s.serial_number), upper(s.serial_number)) > (select length(serial_number), upper(serial_number) from public.pm_master_cartons where target_plan_id = v_target.id order by 1, 2 limit 1)
      and (length(s.serial_number), upper(s.serial_number)) < (select length(serial_number), upper(serial_number) from public.pm_master_cartons where target_plan_id = v_target.id order by 1 desc, 2 desc limit 1)) into v_mixed;
  if v_mixed then
    select coalesce(array_agg(id order by length(serial_number), upper(serial_number)), '{}') into v_ids from public.pm_target_serials where target_plan_id = v_target.id
      and (length(serial_number), upper(serial_number)) > (length(v_code), v_code)
      and (v_next is null or (length(serial_number), upper(serial_number)) < (length(v_next), v_next));
  else
    if v_cartons <> ceil(v_products::numeric / v_target.units_per_carton) then
      raise exception 'The number of cartons and products do not match, so the products in this carton are not known.'; end if;
    select count(*) into v_rank from public.pm_master_cartons where target_plan_id = v_target.id and (length(serial_number), upper(serial_number)) < (length(v_code), v_code);
    select coalesce(array_agg(id order by length(serial_number), upper(serial_number)), '{}') into v_ids from (
      select id, serial_number from public.pm_target_serials where target_plan_id = v_target.id
      order by length(serial_number), upper(serial_number) offset v_rank * v_target.units_per_carton limit v_target.units_per_carton) x;
  end if;
  if cardinality(v_ids) = 0 or cardinality(v_ids) > v_target.units_per_carton or (v_next is not null and cardinality(v_ids) <> v_target.units_per_carton)
     or (p_label_count is not null and p_label_count <> cardinality(v_ids)) then
    raise exception 'This carton should hold % products, but % were found in the target plan. Check the uploaded PDFs.', coalesce(p_label_count, v_target.units_per_carton), cardinality(v_ids);
  end if;
  perform 1 from public.pm_target_serials where id = any (v_ids) for update;
  if exists (select 1 from public.pm_target_serials where id = any (v_ids) and (master_carton_id is not null
      or (scanned_at is not null and production_plan_id is distinct from p_production_plan_id))) then
    raise exception 'A product in this carton is already counted elsewhere'; end if;

  select count(*) filter (where scanned_at is null) into v_left from public.pm_target_serials where production_plan_id = p_production_plan_id;
  select count(*) filter (where scanned_at is null) into v_new from public.pm_target_serials where id = any (v_ids);
  if v_new > 0 and v_left = 0 then raise exception 'The planned quantity of this production plan is already complete'; end if;
  -- Serials were set aside for production plans as a quantity. Exchange them so this plan holds exactly
  -- the products in the carton, and no other plan loses quantity.
  for r in select id, production_plan_id from public.pm_target_serials where id = any (v_ids) and scanned_at is null and production_plan_id is distinct from p_production_plan_id loop
    update public.pm_target_serials set production_plan_id = r.production_plan_id where id = (
      select id from public.pm_target_serials where target_plan_id = v_target.id and scanned_at is null and not (id = any (v_ids))
        and (production_plan_id = p_production_plan_id or (production_plan_id is null and r.production_plan_id is not null))
      order by (production_plan_id is null), length(serial_number) desc, serial_number desc limit 1);
  end loop;
  update public.pm_target_serials set production_plan_id = p_production_plan_id, scanned_at = coalesce(scanned_at, now()),
    scanned_by = coalesce(scanned_by, auth.uid()), master_carton_id = v_carton.id where id = any (v_ids);
  update public.pm_master_cartons set packed_at = now(), packed_by = auth.uid(), production_plan_id = p_production_plan_id where id = v_carton.id returning * into v_carton;
  select array_agg(serial_number order by length(serial_number), upper(serial_number)) into v_names from public.pm_target_serials where id = any (v_ids);
  return jsonb_build_object('carton_id', v_carton.id, 'serial_number', v_carton.serial_number, 'packed_at', v_carton.packed_at, 'counted', v_new, 'products', to_jsonb(v_names));
end; $$;

revoke all on function public.pm_match_plan_serials(uuid,uuid) from public, anon, authenticated;
revoke all on function public.pm_scan_target_serial(text,uuid) from public, anon;
revoke all on function public.pm_scan_carton(text,uuid,integer) from public, anon;
revoke all on function public.pm_live_counts(uuid[]) from public, anon;
revoke all on function public.pm_target_plan_counts() from public, anon;
revoke all on function public.pm_admin_delete_target_plan_with_scans(uuid,integer) from public, anon;
revoke all on function public.pm_sync_plan_serials(uuid,uuid) from public, anon;
revoke all on function public.pm_save_overtime_with_serials(uuid,time,time,integer,jsonb,jsonb,text) from public, anon;
grant execute on function public.pm_scan_target_serial(text,uuid), public.pm_scan_carton(text,uuid,integer), public.pm_live_counts(uuid[]), public.pm_target_plan_counts(),
  public.pm_admin_delete_target_plan_with_scans(uuid,integer), public.pm_sync_plan_serials(uuid,uuid),
  public.pm_save_overtime_with_serials(uuid,time,time,integer,jsonb,jsonb,text) to authenticated;

commit;
notify pgrst, 'reload schema';
