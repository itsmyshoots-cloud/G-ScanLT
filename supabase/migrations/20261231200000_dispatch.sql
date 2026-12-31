-- G-ScanLT dispatch: finished goods stock count, dispatches with scanned or typed quantity, and live stock.
-- Adds new tables and functions only. Production, scan and rework records are not changed.
-- Safe to run more than once.
begin;

-- 1. The new Dispatch tab can be given to users
alter table public.pm_user_profiles drop constraint if exists pm_user_profiles_allowed_tabs_check;
alter table public.pm_user_profiles add constraint pm_user_profiles_allowed_tabs_check
  check (allowed_tabs <@ array['overview','plans','targetPlans','operator','reports','rework','dispatch']::text[]);
do $$
declare d text; changed text;
begin
  d := pg_get_functiondef('private.pm_admin_update_user_access(uuid,text,text,boolean,text[])'::regprocedure);
  if position('''dispatch''' in d) = 0 then
    changed := regexp_replace(d, '''targetPlans''\s*,', '''targetPlans'',''dispatch'',', 'g');
    if changed = d then raise exception 'The access function looks different from expected. Nothing was changed.'; end if;
    execute changed;
  end if;
end $$;

-- 2. Records
create table if not exists public.pm_fg_counts (
  id uuid primary key default gen_random_uuid(),
  brand_id uuid not null references public.pm_brands(id),
  product_id uuid not null references public.pm_products(id),
  model_id uuid not null references public.pm_models(id),
  qty integer not null check (qty >= 0),
  counted_at timestamptz not null default now(),
  counted_by uuid
);
create index if not exists pm_fg_counts_key_idx on public.pm_fg_counts (brand_id, product_id, model_id, counted_at desc);

create table if not exists public.pm_dispatches (
  id uuid primary key default gen_random_uuid(),
  dispatch_no text not null unique,
  status text not null default 'open' check (status in ('open','completed','cancelled')),
  customer text, destination text, invoice_no text, vehicle_no text, driver_name text, transporter text, lr_no text, remarks text,
  created_by uuid, created_at timestamptz not null default now(),
  completed_by uuid, completed_at timestamptz,
  cancelled_by uuid, cancelled_at timestamptz, cancel_reason text
);
create index if not exists pm_dispatches_created_idx on public.pm_dispatches (created_at desc);

create table if not exists public.pm_dispatch_items (
  id uuid primary key default gen_random_uuid(),
  dispatch_id uuid not null references public.pm_dispatches(id) on delete cascade,
  kind text not null check (kind in ('carton','product','typed')),
  brand_id uuid not null references public.pm_brands(id),
  product_id uuid not null references public.pm_products(id),
  model_id uuid not null references public.pm_models(id),
  qty integer not null check (qty > 0),
  label text,
  serials text[] not null default '{}',
  created_by uuid, created_at timestamptz not null default now()
);
create index if not exists pm_dispatch_items_dispatch_idx on public.pm_dispatch_items (dispatch_id);
create index if not exists pm_dispatch_items_key_idx on public.pm_dispatch_items (brand_id, product_id, model_id);
create index if not exists pm_dispatch_items_serials_idx on public.pm_dispatch_items using gin (serials);

-- One row per product that is loaded or gone: the primary key makes a second dispatch of it impossible.
create table if not exists public.pm_dispatch_serials (
  serial_id uuid primary key references public.pm_target_serials(id) on delete restrict,
  item_id uuid not null references public.pm_dispatch_items(id) on delete cascade
);
create index if not exists pm_dispatch_serials_item_idx on public.pm_dispatch_serials (item_id);

-- Read and written only through the functions below.
alter table public.pm_fg_counts enable row level security;
alter table public.pm_dispatches enable row level security;
alter table public.pm_dispatch_items enable row level security;
alter table public.pm_dispatch_serials enable row level security;
revoke all on public.pm_fg_counts, public.pm_dispatches, public.pm_dispatch_items, public.pm_dispatch_serials from public, anon, authenticated;

-- 3. Who may do what
create or replace function public.pm_dispatch_access(p_level text default 'use') returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.pm_user_profiles u where u.id = auth.uid() and u.is_active and (
    u.is_super_admin
    or (p_level = 'count' and u.role = 'admin' and 'dispatch' = any(u.allowed_tabs))
    or (p_level = 'use' and u.role <> 'pending' and 'dispatch' = any(u.allowed_tabs))
    or (p_level = 'see' and u.role <> 'pending' and u.allowed_tabs && array['dispatch','overview','reports']::text[])));
$$;

create or replace function public.pm_open_dispatch(p_id uuid) returns public.pm_dispatches
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_dispatches;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into d from public.pm_dispatches where id = p_id for update;
  if not found then raise exception 'This dispatch no longer exists'; end if;
  if d.status = 'completed' then raise exception 'Dispatch % is already finished', d.dispatch_no; end if;
  if d.status = 'cancelled' then raise exception 'Dispatch % is cancelled', d.dispatch_no; end if;
  return d;
end; $$;

-- 4. Stock per brand, product and model:
--    last count + made since - waiting in rework or rejected - loaded or dispatched since
create or replace function public.pm_fg_stock()
returns table (brand_id uuid, product_id uuid, model_id uuid, brand text, product text, model text,
  counted_qty integer, counted_at timestamptz, made bigint, rework bigint, loading bigint, dispatched bigint, dispatched_today bigint, in_stock bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  if not public.pm_dispatch_access('see') then raise exception 'You do not have access to stock'; end if;
  return query
  with counts as (
    select distinct on (c.brand_id, c.product_id, c.model_id) c.* from public.pm_fg_counts c order by c.brand_id, c.product_id, c.model_id, c.counted_at desc
  ), plan as (
    select p.id, p.brand_id, p.product_id, p.model_id, p.plan_date, c.counted_at as since, (c.counted_at at time zone 'Asia/Kolkata')::date as since_day
    from public.pm_production_plans p left join counts c using (brand_id, product_id, model_id) where p.status in ('published','completed')
  ), scans as (
    select s.production_plan_id as id, count(*) filter (where plan.since is null or s.scanned_at > plan.since) as n
    from public.pm_target_serials s join plan on plan.id = s.production_plan_id where s.scanned_at is not null group by 1
  ), typed as (
    select h.plan_id as id, sum(h.actual_qty) as n from public.pm_hourly_production h join plan on plan.id = h.plan_id
    where not exists (select 1 from scans where scans.id = h.plan_id)
      and (plan.since is null or plan.plan_date > plan.since_day or (plan.plan_date = plan.since_day and h.recorded_at > plan.since)) group by 1
  ), bad as (
    select plan.id, count(*) as n from public.pm_rework_units r left join public.pm_hourly_production h on h.id = r.hourly_production_id
    join plan on plan.id = coalesce(r.plan_id, h.plan_id)
    where r.status <> 'completed' and (plan.since is null or plan.plan_date > plan.since_day or (plan.plan_date = plan.since_day and r.created_at > plan.since)) group by 1
  ), produced as (
    select plan.brand_id, plan.product_id, plan.model_id, sum(coalesce(scans.n, typed.n, 0))::bigint as made, sum(coalesce(bad.n, 0))::bigint as rework
    from plan left join scans on scans.id = plan.id left join typed on typed.id = plan.id left join bad on bad.id = plan.id group by 1, 2, 3
  ), gone as (
    select i.brand_id, i.product_id, i.model_id,
      coalesce(sum(i.qty) filter (where d.status = 'open' and (c.counted_at is null or i.created_at > c.counted_at)), 0)::bigint as loading,
      coalesce(sum(i.qty) filter (where d.status = 'completed' and (c.counted_at is null or i.created_at > c.counted_at)), 0)::bigint as dispatched,
      coalesce(sum(i.qty) filter (where d.status = 'completed' and (d.completed_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date), 0)::bigint as today
    from public.pm_dispatch_items i join public.pm_dispatches d on d.id = i.dispatch_id left join counts c using (brand_id, product_id, model_id)
    where d.status <> 'cancelled' group by 1, 2, 3
  ), keys as (
    select brand_id, product_id, model_id from produced union select brand_id, product_id, model_id from counts union select brand_id, product_id, model_id from gone
  )
  select k.brand_id, k.product_id, k.model_id, b.name::text, pr.name::text, m.model_number::text, c.qty, c.counted_at,
    coalesce(p.made, 0), coalesce(p.rework, 0), coalesce(g.loading, 0), coalesce(g.dispatched, 0), coalesce(g.today, 0),
    case when c.qty is null then null else c.qty + coalesce(p.made, 0) - coalesce(p.rework, 0) - coalesce(g.loading, 0) - coalesce(g.dispatched, 0) end
  from keys k join public.pm_brands b on b.id = k.brand_id join public.pm_products pr on pr.id = k.product_id join public.pm_models m on m.id = k.model_id
  left join counts c on (c.brand_id, c.product_id, c.model_id) = (k.brand_id, k.product_id, k.model_id)
  left join produced p on (p.brand_id, p.product_id, p.model_id) = (k.brand_id, k.product_id, k.model_id)
  left join gone g on (g.brand_id, g.product_id, g.model_id) = (k.brand_id, k.product_id, k.model_id)
  order by pr.name, b.name, m.model_number;
end; $$;

create or replace function public.pm_set_fg_count(p_counts jsonb) returns integer
language plpgsql security definer set search_path = public, pg_temp as $$
declare x jsonb; n integer := 0; v_no text;
begin
  if not public.pm_dispatch_access('count') then raise exception 'Only an Admin or the Super Admin can enter the stock count'; end if;
  if jsonb_typeof(p_counts) is distinct from 'array' or jsonb_array_length(p_counts) = 0 then raise exception 'Enter at least one quantity'; end if;
  perform pg_advisory_xact_lock(hashtext('pm_dispatch_stock'));
  for x in select value from jsonb_array_elements(p_counts) loop
    if (x->>'qty') is null or (x->>'qty')::integer < 0 then raise exception 'The stock quantity must be 0 or more'; end if;
    if not exists (select 1 from public.pm_production_plans where brand_id = (x->>'brand_id')::uuid and product_id = (x->>'product_id')::uuid and model_id = (x->>'model_id')::uuid) then
      raise exception 'This model has no production plan'; end if;
    select d.dispatch_no into v_no from public.pm_dispatch_items i join public.pm_dispatches d on d.id = i.dispatch_id
      where d.status = 'open' and i.brand_id = (x->>'brand_id')::uuid and i.product_id = (x->>'product_id')::uuid and i.model_id = (x->>'model_id')::uuid limit 1;
    if v_no is not null then raise exception 'Finish or cancel dispatch % first. It is loading a model you are counting.', v_no; end if;
    insert into public.pm_fg_counts(brand_id, product_id, model_id, qty, counted_at, counted_by)
      values ((x->>'brand_id')::uuid, (x->>'product_id')::uuid, (x->>'model_id')::uuid, (x->>'qty')::integer, clock_timestamp(), auth.uid());
    n := n + 1;
  end loop;
  return n;
end; $$;

-- 5. Dispatches
create or replace function public.pm_create_dispatch() returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_day text := to_char(now() at time zone 'Asia/Kolkata', 'YYYYMMDD'); v_id uuid; v_next integer;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  perform pg_advisory_xact_lock(hashtext('pm_dispatch_no'));
  select coalesce(max(split_part(dispatch_no, '-', 3)::integer), 0) + 1 into v_next from public.pm_dispatches where dispatch_no like 'DSP-' || v_day || '-%';
  insert into public.pm_dispatches(dispatch_no, created_by) values ('DSP-' || v_day || '-' || lpad(v_next::text, 2, '0'), auth.uid()) returning id into v_id;
  return v_id;
end; $$;

create or replace function public.pm_update_dispatch(p_id uuid, p_details jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.pm_open_dispatch(p_id);
  update public.pm_dispatches set
    customer = left(nullif(btrim(p_details->>'customer'), ''), 200), destination = left(nullif(btrim(p_details->>'destination'), ''), 200),
    invoice_no = left(nullif(btrim(p_details->>'invoice_no'), ''), 100), vehicle_no = left(nullif(upper(btrim(p_details->>'vehicle_no')), ''), 50),
    driver_name = left(nullif(btrim(p_details->>'driver_name'), ''), 100), transporter = left(nullif(btrim(p_details->>'transporter'), ''), 200),
    lr_no = left(nullif(btrim(p_details->>'lr_no'), ''), 100), remarks = left(nullif(btrim(p_details->>'remarks'), ''), 500)
  where id = p_id;
end; $$;

-- A scan: the master carton QR takes every product inside, a product QR takes one unit.
-- p_codes holds the readings of one label: its GM number first, and other codes or the SN printed on it.
create or replace function public.pm_dispatch_scan(p_id uuid, p_codes text[]) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d public.pm_dispatches; v_codes text[]; v_box public.pm_master_cartons; v_one public.pm_target_serials; v_plan public.pm_production_plans;
  v_ids uuid[]; v_names text[]; v_labels text[]; v_total integer; v_no text; v_item uuid; v_label text; v_kind text; v_hits integer;
begin
  d := public.pm_open_dispatch(p_id);
  select array_agg(distinct upper(btrim(x))) into v_codes from unnest(p_codes) x where nullif(btrim(x), '') is not null;
  if v_codes is null then raise exception 'Nothing was scanned'; end if;

  select * into v_box from public.pm_master_cartons where upper(serial_number) = any(v_codes) limit 1;
  if not found then
    select * into v_one from public.pm_target_serials where upper(serial_number) = any(v_codes) limit 1;
    if not found then
      -- By printed number. Different products can share an SN, so only a single match is accepted.
      select count(*) into v_hits from (
        select id from public.pm_master_cartons where upper(sn) = any(v_codes) and packed_at is not null
        union all select s.id from public.pm_target_serials s where upper(s.sn) = any(v_codes) and s.scanned_at is not null
          and not exists (select 1 from public.pm_dispatch_serials g where g.serial_id = s.id)) q;
      if v_hits > 1 then raise exception 'More than one product has this number. Scan the QR code instead.'; end if;
      select * into v_box from public.pm_master_cartons where upper(sn) = any(v_codes) and packed_at is not null limit 1;
      if not found then
        select * into v_one from public.pm_target_serials s where upper(s.sn) = any(v_codes)
          order by (s.scanned_at is not null and not exists (select 1 from public.pm_dispatch_serials g where g.serial_id = s.id)) desc limit 1;
        if not found then raise exception 'This QR is not in any target plan'; end if;
      end if;
    end if;
  end if;

  if v_box.id is not null then
    v_kind := 'carton'; v_label := coalesce(v_box.sn, v_box.serial_number);
    if v_box.packed_at is null then raise exception 'This carton is not recorded in production yet'; end if;
    select count(*) into v_total from public.pm_target_serials where master_carton_id = v_box.id and scanned_at is not null;
    select array_agg(s.id order by s.serial_number), array_agg(s.serial_number order by s.serial_number), array_agg(coalesce(s.sn, s.serial_number) order by s.serial_number)
      into v_ids, v_names, v_labels from public.pm_target_serials s where s.master_carton_id = v_box.id and s.scanned_at is not null
      and not exists (select 1 from public.pm_dispatch_serials g where g.serial_id = s.id);
    if v_total = 0 then raise exception 'No products are recorded in this carton'; end if;
  else
    v_kind := 'product'; v_label := coalesce(v_one.sn, v_one.serial_number); v_total := 1;
    if v_one.scanned_at is null or v_one.production_plan_id is null then raise exception 'This product is not recorded in production yet'; end if;
    if not exists (select 1 from public.pm_dispatch_serials where serial_id = v_one.id) then
      v_ids := array[v_one.id]; v_names := array[v_one.serial_number]; v_labels := array[v_label]; end if;
  end if;
  if v_ids is null then
    select x.dispatch_no into v_no from public.pm_dispatch_serials g join public.pm_dispatch_items i on i.id = g.item_id join public.pm_dispatches x on x.id = i.dispatch_id
      join public.pm_target_serials s on s.id = g.serial_id where s.id = v_one.id or s.master_carton_id = v_box.id limit 1;
    raise exception 'Already loaded in %', case when v_no = d.dispatch_no then 'this dispatch' else v_no end;
  end if;
  if exists (select 1 from public.pm_rework_units r where r.status <> 'completed' and r.serial_number is not null and (upper(r.serial_number) = any(select upper(x) from unnest(v_names || v_labels) x))) then
    raise exception 'This unit is waiting in rework or finally rejected'; end if;

  select p.* into v_plan from public.pm_target_serials s join public.pm_production_plans p on p.id = s.production_plan_id where s.id = v_ids[1];
  if not found then raise exception 'The production plan of this product was not found'; end if;
  insert into public.pm_dispatch_items(dispatch_id, kind, brand_id, product_id, model_id, qty, label, serials, created_by, created_at)
    values (p_id, v_kind, v_plan.brand_id, v_plan.product_id, v_plan.model_id, cardinality(v_ids), v_label, v_names || v_labels, auth.uid(), clock_timestamp()) returning id into v_item;
  begin
    insert into public.pm_dispatch_serials(serial_id, item_id) select x, v_item from unnest(v_ids) x;
  exception when unique_violation then raise exception 'Already loaded in another dispatch'; end;
  return jsonb_build_object('kind', v_kind, 'label', v_label, 'qty', cardinality(v_ids), 'inside', v_total);
end; $$;

create or replace function public.pm_dispatch_add_qty(p_id uuid, p_brand uuid, p_product uuid, p_model uuid, p_qty integer) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_free bigint;
begin
  perform pg_advisory_xact_lock(hashtext('pm_dispatch_stock'));
  perform public.pm_open_dispatch(p_id);
  if p_qty is null or p_qty < 1 then raise exception 'Enter a quantity of 1 or more'; end if;
  select s.in_stock into v_free from public.pm_fg_stock() s where s.brand_id = p_brand and s.product_id = p_product and s.model_id = p_model;
  if not found then raise exception 'Select a product'; end if;
  if v_free is null then raise exception 'Enter the stock count of this model first'; end if;
  if p_qty > v_free then raise exception 'Only % in stock', greatest(v_free, 0); end if;
  insert into public.pm_dispatch_items(dispatch_id, kind, brand_id, product_id, model_id, qty, created_by, created_at) values (p_id, 'typed', p_brand, p_product, p_model, p_qty, auth.uid(), clock_timestamp());
end; $$;

create or replace function public.pm_dispatch_remove_item(p_item uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select dispatch_id into v_id from public.pm_dispatch_items where id = p_item;
  if not found then raise exception 'This line was already removed'; end if;
  perform public.pm_open_dispatch(v_id);
  delete from public.pm_dispatch_items where id = p_item;
end; $$;

create or replace function public.pm_finish_dispatch(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_dispatches;
begin
  d := public.pm_open_dispatch(p_id);
  if d.customer is null then raise exception 'Enter the customer first'; end if;
  if d.invoice_no is null then raise exception 'Enter the invoice or challan number first'; end if;
  if not exists (select 1 from public.pm_dispatch_items where dispatch_id = p_id) then raise exception 'Nothing is loaded yet'; end if;
  update public.pm_dispatches set status = 'completed', completed_at = now(), completed_by = auth.uid() where id = p_id;
end; $$;

-- An open dispatch can be cancelled by its users, a finished one by the Super Admin only.
-- The lines stay readable, and the units are back in stock.
create or replace function public.pm_cancel_dispatch(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_dispatches;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into d from public.pm_dispatches where id = p_id for update;
  if not found then return; end if;
  if d.status = 'cancelled' then raise exception 'This dispatch is already cancelled'; end if;
  if d.status = 'completed' and not public.pm_dispatch_access('super') then raise exception 'Only the Super Admin can cancel a finished dispatch'; end if;
  -- Opened by mistake: nothing loaded, so nothing to keep.
  if d.status = 'open' and not exists (select 1 from public.pm_dispatch_items where dispatch_id = p_id) then delete from public.pm_dispatches where id = p_id; return; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Enter the reason for cancelling'; end if;
  delete from public.pm_dispatch_serials where item_id in (select id from public.pm_dispatch_items where dispatch_id = p_id);
  update public.pm_dispatches set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = left(btrim(p_reason), 300) where id = p_id;
end; $$;

-- The Super Admin can open a finished dispatch again to correct it.
create or replace function public.pm_reopen_dispatch(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('super') then raise exception 'Only the Super Admin can correct a finished dispatch'; end if;
  update public.pm_dispatches set status = 'open', completed_at = null, completed_by = null where id = p_id and status = 'completed';
  if not found then raise exception 'This dispatch is not finished'; end if;
end; $$;

create or replace function public.pm_dispatch_detail(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  return (select to_jsonb(d) || jsonb_build_object('created_name', u.full_name, 'completed_name', f.full_name, 'items', coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'brand', b.name, 'product', p.name, 'model', m.model_number, 'qty', i.qty, 'label', i.label,
      'labels', to_jsonb(i.serials[cardinality(i.serials) / 2 + 1:]), 'at', i.created_at) order by i.created_at desc)
    from public.pm_dispatch_items i join public.pm_brands b on b.id = i.brand_id join public.pm_products p on p.id = i.product_id join public.pm_models m on m.id = i.model_id
    where i.dispatch_id = d.id), '[]'::jsonb))
  from public.pm_dispatches d left join public.pm_user_profiles u on u.id = d.created_by left join public.pm_user_profiles f on f.id = d.completed_by where d.id = p_id);
end; $$;

-- Days are dispatch days in India. A search looks at every date: number, customer, invoice, vehicle, LR or one serial.
create or replace function public.pm_dispatch_list(p_from date, p_to date, p_search text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare q text := nullif(btrim(p_search), '');
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  return (select coalesce(jsonb_agg(x.j order by x.open_first, x.at desc), '[]'::jsonb) from (
    select d.created_at as at, case when d.status = 'open' then 0 else 1 end as open_first, to_jsonb(d) || jsonb_build_object('created_name', u.full_name, 'lines', coalesce((
      select jsonb_agg(jsonb_build_object('brand', t.brand, 'product', t.product, 'model', t.model, 'qty', t.qty) order by t.qty desc) from (
        select b.name as brand, p.name as product, m.model_number as model, sum(i.qty) as qty from public.pm_dispatch_items i
        join public.pm_brands b on b.id = i.brand_id join public.pm_products p on p.id = i.product_id join public.pm_models m on m.id = i.model_id
        where i.dispatch_id = d.id group by 1, 2, 3) t), '[]'::jsonb)) as j
    from public.pm_dispatches d left join public.pm_user_profiles u on u.id = d.created_by
    where case when q is not null then
        position(lower(q) in lower(concat_ws(' ', d.dispatch_no, d.customer, d.destination, d.invoice_no, d.vehicle_no, d.transporter, d.lr_no))) > 0
        or exists (select 1 from public.pm_dispatch_items i where i.dispatch_id = d.id and i.serials && array[upper(q), q, 'SN' || q])
      else d.status = 'open' or ((p_from is null or (coalesce(d.completed_at, d.created_at) at time zone 'Asia/Kolkata')::date >= p_from)
        and (p_to is null or (coalesce(d.completed_at, d.created_at) at time zone 'Asia/Kolkata')::date <= p_to)) end
    order by open_first, d.created_at desc limit 500) x);
end; $$;

do $$ declare f text; begin
  foreach f in array array['pm_dispatch_access(text)','pm_fg_stock()','pm_set_fg_count(jsonb)','pm_create_dispatch()','pm_update_dispatch(uuid,jsonb)','pm_dispatch_scan(uuid,text[])',
    'pm_dispatch_add_qty(uuid,uuid,uuid,uuid,integer)','pm_dispatch_remove_item(uuid)','pm_finish_dispatch(uuid)','pm_cancel_dispatch(uuid,text)','pm_reopen_dispatch(uuid)','pm_dispatch_detail(uuid)','pm_dispatch_list(date,date,text)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon'; execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
end $$;
revoke all on function public.pm_open_dispatch(uuid) from public, anon, authenticated;
-- Stops the installation if a column that the stock calculation needs has another name in this database.
do $$ begin
  perform h.plan_id, h.actual_qty, h.recorded_at from public.pm_hourly_production h limit 0;
  perform r.plan_id, r.hourly_production_id, r.status, r.serial_number, r.created_at from public.pm_rework_units r limit 0;
  perform p.brand_id, p.product_id, p.model_id, p.plan_date, p.status from public.pm_production_plans p limit 0;
  perform s.serial_number, s.sn, s.scanned_at, s.production_plan_id, s.master_carton_id from public.pm_target_serials s limit 0;
  perform c.serial_number, c.sn, c.packed_at from public.pm_master_cartons c limit 0;
  perform u.full_name, u.role, u.is_active, u.is_super_admin, u.allowed_tabs from public.pm_user_profiles u limit 0;
  perform b.name, d.name, m.model_number from public.pm_brands b, public.pm_products d, public.pm_models m limit 0;
end $$;
commit;
notify pgrst, 'reload schema';
select 'Done: dispatch is installed' as result;
