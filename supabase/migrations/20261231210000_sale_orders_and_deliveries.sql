-- G-ScanLT dispatch: sale order (whole PO) -> one or more deliveries loaded by QR scan.
-- Replaces the first dispatch version, whose tables are removed only when they hold no records.
-- Production, scan and rework records are not changed. Safe to run more than once.
begin;

-- 1. The Dispatch tab can be given to users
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

-- 2. Remove the first version
drop function if exists public.pm_fg_stock();
drop function if exists public.pm_set_fg_count(jsonb);
drop function if exists public.pm_create_dispatch();
drop function if exists public.pm_update_dispatch(uuid, jsonb);
drop function if exists public.pm_dispatch_scan(uuid, text[]);
drop function if exists public.pm_dispatch_add_qty(uuid, uuid, uuid, uuid, integer);
drop function if exists public.pm_dispatch_remove_item(uuid);
drop function if exists public.pm_finish_dispatch(uuid);
drop function if exists public.pm_cancel_dispatch(uuid, text);
drop function if exists public.pm_reopen_dispatch(uuid);
drop function if exists public.pm_dispatch_detail(uuid);
drop function if exists public.pm_dispatch_list(date, date, text);
do $$ declare used boolean := false; begin
  if to_regclass('public.pm_dispatches') is not null and to_regclass('public.pm_fg_counts') is not null then
    execute 'select exists (select 1 from public.pm_dispatches) or exists (select 1 from public.pm_fg_counts)' into used;
    if not used then
      drop function if exists public.pm_open_dispatch(uuid);
      drop table if exists public.pm_dispatch_serials;
      drop table if exists public.pm_dispatch_items;
      drop table if exists public.pm_dispatches;
      drop table if exists public.pm_fg_counts;
    end if;
  end if;
end $$;

-- 3. Records
create table if not exists public.pm_sale_orders (
  id uuid primary key default gen_random_uuid(),
  order_no text not null unique,
  po_number text not null,
  customer text,
  brand_id uuid not null references public.pm_brands(id),
  product_id uuid not null references public.pm_products(id),
  model_id uuid not null references public.pm_models(id),
  qty integer not null check (qty > 0),
  older_stock boolean not null default false,
  status text not null default 'open' check (status in ('open','closed')),
  created_by uuid, created_at timestamptz not null default now(),
  closed_by uuid, closed_at timestamptz, close_reason text
);
create table if not exists public.pm_deliveries (
  id uuid primary key default gen_random_uuid(),
  delivery_no text not null unique,
  order_id uuid not null references public.pm_sale_orders(id),
  status text not null default 'loading' check (status in ('loading','delivered','cancelled')),
  invoice_no text, vehicle_no text, transport text, vehicle_size text, remarks text,
  created_by uuid, created_at timestamptz not null default now(),
  delivered_by uuid, delivered_at timestamptz,
  cancelled_by uuid, cancelled_at timestamptz, cancel_reason text
);
create index if not exists pm_deliveries_order_idx on public.pm_deliveries (order_id);
create table if not exists public.pm_delivery_items (
  id uuid primary key default gen_random_uuid(),
  delivery_id uuid not null references public.pm_deliveries(id) on delete cascade,
  kind text not null check (kind in ('carton','product')),
  older boolean not null default false,
  qty integer not null check (qty > 0),
  label text not null,
  serials text[] not null default '{}',
  created_by uuid, created_at timestamptz not null default now()
);
create index if not exists pm_delivery_items_delivery_idx on public.pm_delivery_items (delivery_id);
create index if not exists pm_delivery_items_serials_idx on public.pm_delivery_items using gin (serials);
-- One row per product, and per QR code of older stock, that is loaded or gone. The keys make a second delivery impossible.
create table if not exists public.pm_delivery_serials (
  serial_id uuid primary key references public.pm_target_serials(id) on delete restrict,
  item_id uuid not null references public.pm_delivery_items(id) on delete cascade
);
create index if not exists pm_delivery_serials_item_idx on public.pm_delivery_serials (item_id);
create table if not exists public.pm_delivery_codes (
  code text primary key,
  item_id uuid not null references public.pm_delivery_items(id) on delete cascade
);
create index if not exists pm_delivery_codes_item_idx on public.pm_delivery_codes (item_id);

-- Read and written only through the functions below.
alter table public.pm_sale_orders enable row level security;
alter table public.pm_deliveries enable row level security;
alter table public.pm_delivery_items enable row level security;
alter table public.pm_delivery_serials enable row level security;
alter table public.pm_delivery_codes enable row level security;
revoke all on public.pm_sale_orders, public.pm_deliveries, public.pm_delivery_items, public.pm_delivery_serials, public.pm_delivery_codes from public, anon, authenticated;

create or replace function public.pm_dispatch_access(p_level text default 'use') returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.pm_user_profiles u where u.id = auth.uid() and u.is_active and (
    u.is_super_admin
    or (p_level = 'use' and u.role <> 'pending' and 'dispatch' = any(u.allowed_tabs))
    or (p_level = 'see' and u.role <> 'pending' and u.allowed_tabs && array['dispatch','overview','reports']::text[])));
$$;

-- QR scanning started on this day. Stock is exact from here on; older production has no QR records.
create or replace function public.pm_qr_start() returns timestamptz language sql immutable as $$ select timestamptz '2026-12-30 00:00:00+05:30' $$;

-- 4. Stock per brand, product and model, from QR records only:
--    scanned in production - waiting in rework or rejected - loaded or delivered
create or replace function public.pm_dispatch_stock()
returns table (brand_id uuid, product_id uuid, model_id uuid, brand text, product text, model text,
  made bigint, rework bigint, loading bigint, delivered bigint, in_stock bigint, on_order bigint, delivered_today bigint, older_made bigint)
language plpgsql stable security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  if not public.pm_dispatch_access('see') then raise exception 'You do not have access to stock'; end if;
  return query
  with plan as (
    select p.id, p.brand_id, p.product_id, p.model_id from public.pm_production_plans p where p.status in ('published','completed')
  ), units as (
    select plan.brand_id, plan.product_id, plan.model_id, count(*) as made,
      count(*) filter (where d.status = 'loading') as loading, count(*) filter (where d.status = 'delivered') as delivered
    from public.pm_target_serials s join plan on plan.id = s.production_plan_id
    left join public.pm_delivery_serials g on g.serial_id = s.id left join public.pm_delivery_items i on i.id = g.item_id left join public.pm_deliveries d on d.id = i.delivery_id
    where s.scanned_at >= public.pm_qr_start() group by 1, 2, 3
  ), scanned as (
    select distinct s.production_plan_id as id from public.pm_target_serials s where s.scanned_at >= public.pm_qr_start()
  ), bad as (
    select plan.brand_id, plan.product_id, plan.model_id, count(*) as n from public.pm_rework_units r
    left join public.pm_hourly_production h on h.id = r.hourly_production_id join plan on plan.id = coalesce(r.plan_id, h.plan_id) join scanned on scanned.id = plan.id
    where r.status <> 'completed' group by 1, 2, 3
  ), typed as (
    select plan.brand_id, plan.product_id, plan.model_id, sum(h.actual_qty) as n from public.pm_hourly_production h join plan on plan.id = h.plan_id
    where not exists (select 1 from scanned where scanned.id = plan.id) group by 1, 2, 3
  ), orders as (
    select o.brand_id, o.product_id, o.model_id, o.status, o.qty,
      coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status <> 'cancelled'), 0) as used,
      coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status = 'delivered'
        and (d.delivered_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date), 0) as today
    from public.pm_sale_orders o
  ), booked as (
    select o.brand_id, o.product_id, o.model_id, sum(greatest(0, o.qty - o.used)) filter (where o.status = 'open') as n, sum(o.today) as today from orders o group by 1, 2, 3
  ), keys as (select distinct plan.brand_id, plan.product_id, plan.model_id from plan)
  select k.brand_id, k.product_id, k.model_id, b.name::text, p.name::text, m.model_number::text,
    coalesce(u.made, 0)::bigint, coalesce(x.n, 0)::bigint, coalesce(u.loading, 0)::bigint, coalesce(u.delivered, 0)::bigint,
    (coalesce(u.made, 0) - coalesce(x.n, 0) - coalesce(u.loading, 0) - coalesce(u.delivered, 0))::bigint,
    coalesce(o.n, 0)::bigint, coalesce(o.today, 0)::bigint, coalesce(t.n, 0)::bigint
  from keys k join public.pm_brands b on b.id = k.brand_id join public.pm_products p on p.id = k.product_id join public.pm_models m on m.id = k.model_id
  left join units u on (u.brand_id, u.product_id, u.model_id) = (k.brand_id, k.product_id, k.model_id)
  left join bad x on (x.brand_id, x.product_id, x.model_id) = (k.brand_id, k.product_id, k.model_id)
  left join typed t on (t.brand_id, t.product_id, t.model_id) = (k.brand_id, k.product_id, k.model_id)
  left join booked o on (o.brand_id, o.product_id, o.model_id) = (k.brand_id, k.product_id, k.model_id)
  order by b.name, p.name, m.model_number;
end; $$;

create or replace function public.pm_order_used(p_order uuid) returns integer language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce(sum(i.qty), 0)::integer from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = p_order and d.status <> 'cancelled';
$$;
create or replace function public.pm_next_number(p_prefix text) returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare v_day text := to_char(now() at time zone 'Asia/Kolkata', 'YYYYMMDD'); v integer;
begin
  perform pg_advisory_xact_lock(hashtext('pm_number_' || p_prefix));
  select coalesce(max(split_part(x, '-', 3)::integer), 0) + 1 into v from (select order_no as x from public.pm_sale_orders union all select delivery_no from public.pm_deliveries) q where x like p_prefix || '-' || v_day || '-%';
  return p_prefix || '-' || v_day || '-' || lpad(v::text, 2, '0');
end; $$;

-- 5. Sale orders. p_order: brand_id, product_id, model_id, qty, po_number, customer, older_stock
create or replace function public.pm_save_sale_order(p_id uuid, p_order jsonb) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid; v_qty integer := (p_order->>'qty')::integer; v_po text := left(nullif(btrim(p_order->>'po_number'), ''), 100); o public.pm_sale_orders; v_used integer;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  if v_po is null then raise exception 'Enter the PO number'; end if;
  if v_qty is null or v_qty < 1 then raise exception 'Enter an order quantity of 1 or more'; end if;
  if p_id is null then
    if not exists (select 1 from public.pm_production_plans where brand_id = (p_order->>'brand_id')::uuid and product_id = (p_order->>'product_id')::uuid and model_id = (p_order->>'model_id')::uuid) then
      raise exception 'Select the brand, product and model'; end if;
    insert into public.pm_sale_orders(order_no, po_number, customer, brand_id, product_id, model_id, qty, older_stock, created_by)
      values (public.pm_next_number('SO'), v_po, left(nullif(btrim(p_order->>'customer'), ''), 200), (p_order->>'brand_id')::uuid, (p_order->>'product_id')::uuid, (p_order->>'model_id')::uuid, v_qty, coalesce((p_order->>'older_stock')::boolean, false), auth.uid())
      returning id into v_id;
    return v_id;
  end if;
  -- The product of an order never changes; quantity, PO, customer and the older stock setting can.
  select * into o from public.pm_sale_orders where id = p_id for update;
  if not found then raise exception 'This sale order no longer exists'; end if;
  if o.status = 'closed' then raise exception 'Sale order % is closed', o.order_no; end if;
  v_used := public.pm_order_used(p_id);
  if v_qty < v_used then raise exception '% units are already loaded or delivered, so the quantity cannot be lower', v_used; end if;
  update public.pm_sale_orders set po_number = v_po, customer = left(nullif(btrim(p_order->>'customer'), ''), 200), qty = v_qty, older_stock = coalesce((p_order->>'older_stock')::boolean, false) where id = p_id;
  return p_id;
end; $$;

-- Closes an order whose remaining quantity will not be delivered. An order without any delivery is removed when no reason is needed to keep it.
create or replace function public.pm_close_sale_order(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.pm_sale_orders;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into o from public.pm_sale_orders where id = p_id for update;
  if not found or o.status = 'closed' then raise exception 'This sale order is already closed'; end if;
  if exists (select 1 from public.pm_deliveries where order_id = p_id and status = 'loading') then raise exception 'A delivery of this order is still loading. Close or cancel it first.'; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Enter the reason'; end if;
  update public.pm_sale_orders set status = 'closed', closed_at = now(), closed_by = auth.uid(), close_reason = left(btrim(p_reason), 300) where id = p_id;
end; $$;
create or replace function public.pm_reopen_sale_order(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('super') then raise exception 'Only the Super Admin can open a closed sale order again'; end if;
  update public.pm_sale_orders set status = 'open', closed_at = null, closed_by = null, close_reason = null where id = p_id and status = 'closed';
  if not found then raise exception 'This sale order is not closed'; end if;
end; $$;

-- 6. Deliveries
create or replace function public.pm_loading_delivery(p_id uuid) returns public.pm_deliveries
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_deliveries;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into d from public.pm_deliveries where id = p_id for update;
  if not found then raise exception 'This delivery no longer exists'; end if;
  if d.status <> 'loading' then raise exception 'Delivery % is already %', d.delivery_no, case d.status when 'delivered' then 'closed' else 'cancelled' end; end if;
  return d;
end; $$;

create or replace function public.pm_create_delivery(p_order uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.pm_sale_orders; v_id uuid;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into o from public.pm_sale_orders where id = p_order for update;
  if not found then raise exception 'This sale order no longer exists'; end if;
  if o.status = 'closed' then raise exception 'Sale order % is closed', o.order_no; end if;
  if public.pm_order_used(p_order) >= o.qty then raise exception 'The whole quantity of % is already loaded or delivered', o.order_no; end if;
  insert into public.pm_deliveries(delivery_no, order_id, created_by) values (public.pm_next_number('DEL'), p_order, auth.uid()) returning id into v_id;
  return v_id;
end; $$;

create or replace function public.pm_update_delivery(p_id uuid, p_details jsonb) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.pm_loading_delivery(p_id);
  update public.pm_deliveries set invoice_no = left(nullif(btrim(p_details->>'invoice_no'), ''), 100), vehicle_no = left(nullif(upper(btrim(p_details->>'vehicle_no')), ''), 50),
    transport = left(nullif(btrim(p_details->>'transport'), ''), 200), vehicle_size = left(nullif(btrim(p_details->>'vehicle_size'), ''), 100), remarks = left(nullif(btrim(p_details->>'remarks'), ''), 500) where id = p_id;
end; $$;

-- One scan while loading. p_code is the GM number on the label, p_sn the printed SN (SN3108 or SN3108-3111), p_count the units on a carton label.
-- Recorded products must be of the ordered model. A QR without a production record is taken only when the order allows older stock.
create or replace function public.pm_delivery_scan(p_id uuid, p_code text, p_sn text default null, p_count integer default null) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  d public.pm_deliveries; o public.pm_sale_orders; v_code text := upper(regexp_replace(coalesce(p_code, ''), '\s', '', 'g')); v_sn text := upper(nullif(btrim(p_sn), ''));
  v_box public.pm_master_cartons; v_one public.pm_target_serials; v_plan public.pm_production_plans; v_target public.pm_target_plans;
  v_key text; v_ids uuid[]; v_names text[]; v_labels text[]; v_codes text[]; v_total integer; v_qty integer; v_no text; v_item uuid; v_label text; v_kind text; v_older boolean := false; v_free integer; v_hits integer; a bigint; b bigint;
begin
  d := public.pm_loading_delivery(p_id);
  select * into o from public.pm_sale_orders where id = d.order_id for update;
  if v_code = '' then raise exception 'Nothing was scanned'; end if;
  v_key := o.brand_id || '|' || o.product_id || '|' || o.model_id || '|';

  -- What was scanned? The GM number first, then the printed SN within the ordered model.
  select * into v_box from public.pm_master_cartons where upper(serial_number) = v_code;
  if not found then select * into v_one from public.pm_target_serials where upper(serial_number) = v_code; end if;
  if v_box.id is null and v_one.id is null and v_code ~ '^SN[0-9]+(-[0-9]+)?$' then
    v_sn := v_code;
    select count(*) into v_hits from public.pm_target_serials s join public.pm_production_plans p on p.id = s.production_plan_id
      where upper(s.sn) = v_code and s.scanned_at is not null and (p.brand_id, p.product_id, p.model_id) = (o.brand_id, o.product_id, o.model_id);
    if v_hits > 1 then raise exception 'More than one product has this number. Scan the QR code instead.'; end if;
    select s.* into v_one from public.pm_target_serials s join public.pm_production_plans p on p.id = s.production_plan_id
      where upper(s.sn) = v_code and s.scanned_at is not null and (p.brand_id, p.product_id, p.model_id) = (o.brand_id, o.product_id, o.model_id);
    if not found then select c.* into v_box from public.pm_master_cartons c join public.pm_production_plans p on p.id = c.production_plan_id
      where upper(c.sn) = v_code and c.packed_at is not null and (p.brand_id, p.product_id, p.model_id) = (o.brand_id, o.product_id, o.model_id) limit 1; end if;
  end if;

  if v_box.id is not null then
    v_kind := 'carton'; v_label := coalesce(v_box.sn, v_sn, v_box.serial_number);
    select count(*) into v_total from public.pm_target_serials where master_carton_id = v_box.id and scanned_at is not null;
    if v_total > 0 then
      select array_agg(s.id order by s.serial_number), array_agg(s.serial_number order by s.serial_number), array_agg(coalesce(s.sn, s.serial_number) order by s.serial_number)
        into v_ids, v_names, v_labels from public.pm_target_serials s where s.master_carton_id = v_box.id and s.scanned_at is not null and not exists (select 1 from public.pm_delivery_serials g where g.serial_id = s.id);
      select p.* into v_plan from public.pm_target_serials s join public.pm_production_plans p on p.id = s.production_plan_id where s.master_carton_id = v_box.id and s.scanned_at is not null limit 1;
    else v_older := true; select * into v_target from public.pm_target_plans where id = v_box.target_plan_id; end if;
  elsif v_one.id is not null then
    v_kind := 'product'; v_label := coalesce(v_one.sn, v_sn, v_one.serial_number); v_total := 1;
    if v_one.scanned_at is not null and v_one.production_plan_id is not null then
      select * into v_plan from public.pm_production_plans where id = v_one.production_plan_id;
      if not exists (select 1 from public.pm_delivery_serials where serial_id = v_one.id) then v_ids := array[v_one.id]; v_names := array[v_one.serial_number]; v_labels := array[v_label]; end if;
    else v_older := true; select * into v_target from public.pm_target_plans where id = v_one.target_plan_id; end if;
  else v_older := true; end if;

  if not v_older then
    if v_plan.id is not null and (v_plan.brand_id, v_plan.product_id, v_plan.model_id) is distinct from (o.brand_id, o.product_id, o.model_id) then
      raise exception 'Wrong product. This is %', (select concat_ws(' ', x.name, y.name, z.model_number) from public.pm_brands x, public.pm_products y, public.pm_models z where x.id = v_plan.brand_id and y.id = v_plan.product_id and z.id = v_plan.model_id); end if;
    if v_ids is null then
      select x.delivery_no into v_no from public.pm_delivery_serials g join public.pm_delivery_items i on i.id = g.item_id join public.pm_deliveries x on x.id = i.delivery_id join public.pm_target_serials s on s.id = g.serial_id
        where s.id = v_one.id or s.master_carton_id = v_box.id limit 1;
      raise exception 'Already loaded in %', case when v_no = d.delivery_no then 'this delivery' else v_no end;
    end if;
    if exists (select 1 from public.pm_rework_units r where r.status <> 'completed' and r.serial_number is not null and upper(r.serial_number) = any(select upper(x) from unnest(v_names || v_labels) x)) then
      raise exception 'This unit is waiting in rework or finally rejected'; end if;
    v_qty := cardinality(v_ids);
  else
    if not o.older_stock and v_target.id is not null then raise exception 'Not scanned in production yet. Scan it in the Operator tab first.'; end if;
    if not o.older_stock then raise exception 'Not recorded in production. If this is older stock, turn on "Older stock" in the sale order.'; end if;
    if v_target.id is not null and upper(btrim(v_target.model_number)) is distinct from (select upper(btrim(model_number)) from public.pm_models where id = o.model_id) then
      raise exception 'Wrong product. This label belongs to %', concat_ws(' ', v_target.brand_name, v_target.product_name, v_target.model_number); end if;
    if v_target.id is null and (length(v_code) < 6 or v_code !~ '[A-Z]' or v_code !~ '[0-9]') then raise exception 'This is not a product QR. Scan the QR with the GM number.'; end if;
    if p_count is not null and p_count not between 1 and 500 then raise exception 'The number of units on this label is not readable'; end if;
    if v_kind is null then v_kind := case when coalesce(p_count, 1) > 1 then 'carton' else 'product' end; end if;
    v_qty := case when v_kind = 'carton' then coalesce(p_count, v_target.units_per_carton, 1) else 1 end;
    v_label := coalesce(v_label, v_sn, v_code); v_total := v_qty; v_names := array[v_code]; v_labels := array[v_label];
    -- Every SN printed on the label is remembered, so a product cannot be loaded again after its carton.
    if v_code !~ '^SN[0-9]' then v_codes := array[v_code]; end if;
    if v_sn ~ '^SN[0-9]{1,12}(-[0-9]{1,12})?$' then
      a := substring(v_sn from '^SN([0-9]+)')::bigint; b := coalesce(substring(v_sn from '-([0-9]+)$')::bigint, a);
      if b >= a and b - a < 500 then select v_codes || array_agg(v_key || 'SN' || x), case when b > a then array_agg('SN' || x) else v_labels end into v_codes, v_labels from generate_series(a, b) x; end if;
    end if;
    select x.delivery_no into v_no from public.pm_delivery_codes c join public.pm_delivery_items i on i.id = c.item_id join public.pm_deliveries x on x.id = i.delivery_id where c.code = any(v_codes) limit 1;
    if v_no is not null then raise exception 'Already loaded in %', case when v_no = d.delivery_no then 'this delivery' else v_no end; end if;
    if v_one.id is not null then
      if exists (select 1 from public.pm_delivery_serials where serial_id = v_one.id) then raise exception 'Already loaded in another delivery'; end if;
      v_ids := array[v_one.id];
    end if;
  end if;

  v_free := o.qty - public.pm_order_used(o.id);
  if v_free <= 0 then raise exception 'The sale order quantity of % is complete', o.qty; end if;
  if v_qty > v_free then raise exception 'Only % left on this sale order, and this carton has %', v_free, v_qty; end if;

  insert into public.pm_delivery_items(delivery_id, kind, older, qty, label, serials, created_by, created_at) values (p_id, v_kind, v_older, v_qty, v_label, v_names || v_labels, auth.uid(), clock_timestamp()) returning id into v_item;
  begin
    if v_ids is not null then insert into public.pm_delivery_serials(serial_id, item_id) select x, v_item from unnest(v_ids) x; end if;
    if v_codes is not null then insert into public.pm_delivery_codes(code, item_id) select distinct x, v_item from unnest(v_codes) x; end if;
  exception when unique_violation then raise exception 'Already loaded in another delivery'; end;
  return jsonb_build_object('kind', v_kind, 'label', v_label, 'qty', v_qty, 'inside', v_total, 'older', v_older, 'left', v_free - v_qty);
end; $$;

create or replace function public.pm_delivery_remove_item(p_item uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_id uuid;
begin
  select delivery_id into v_id from public.pm_delivery_items where id = p_item;
  if not found then raise exception 'This line was already removed'; end if;
  perform public.pm_loading_delivery(v_id);
  delete from public.pm_delivery_items where id = p_item;
end; $$;

create or replace function public.pm_close_delivery(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_deliveries;
begin
  d := public.pm_loading_delivery(p_id);
  if d.invoice_no is null then raise exception 'Enter the invoice number first'; end if;
  if d.vehicle_no is null then raise exception 'Enter the vehicle number first'; end if;
  if d.transport is null then raise exception 'Enter the transport first'; end if;
  if d.vehicle_size is null then raise exception 'Enter the vehicle size first'; end if;
  if not exists (select 1 from public.pm_delivery_items where delivery_id = p_id) then raise exception 'Nothing is loaded yet'; end if;
  update public.pm_deliveries set status = 'delivered', delivered_at = now(), delivered_by = auth.uid() where id = p_id;
end; $$;

-- While loading, its users can cancel; a closed delivery only the Super Admin. The lines stay readable and the units are free again.
create or replace function public.pm_cancel_delivery(p_id uuid, p_reason text) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare d public.pm_deliveries;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into d from public.pm_deliveries where id = p_id for update;
  if not found then return; end if;
  if d.status = 'cancelled' then raise exception 'This delivery is already cancelled'; end if;
  if d.status = 'delivered' and not public.pm_dispatch_access('super') then raise exception 'Only the Super Admin can cancel a closed delivery'; end if;
  if d.status = 'loading' and not exists (select 1 from public.pm_delivery_items where delivery_id = p_id) then delete from public.pm_deliveries where id = p_id; return; end if;
  if nullif(btrim(p_reason), '') is null then raise exception 'Enter the reason for cancelling'; end if;
  delete from public.pm_delivery_serials where item_id in (select id from public.pm_delivery_items where delivery_id = p_id);
  delete from public.pm_delivery_codes where item_id in (select id from public.pm_delivery_items where delivery_id = p_id);
  update public.pm_deliveries set status = 'cancelled', cancelled_at = now(), cancelled_by = auth.uid(), cancel_reason = left(btrim(p_reason), 300) where id = p_id;
end; $$;
create or replace function public.pm_reopen_delivery(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('super') then raise exception 'Only the Super Admin can correct a closed delivery'; end if;
  update public.pm_deliveries set status = 'loading', delivered_at = null, delivered_by = null where id = p_id and status = 'delivered';
  if not found then raise exception 'This delivery is not closed'; end if;
end; $$;

-- 7. Reading
create or replace function public.pm_order_json(o public.pm_sale_orders) returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(o) || jsonb_build_object('brand', b.name, 'product', p.name, 'model', m.model_number, 'created_name', u.full_name,
    'loading', coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status = 'loading'), 0),
    'delivered', coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status = 'delivered'), 0),
    'deliveries', (select count(*) from public.pm_deliveries d where d.order_id = o.id and d.status <> 'cancelled'))
  from public.pm_brands b, public.pm_products p, public.pm_models m left join public.pm_user_profiles u on u.id = o.created_by where b.id = o.brand_id and p.id = o.product_id and m.id = o.model_id;
$$;
create or replace function public.pm_sale_order_list() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  return (select coalesce(jsonb_agg(public.pm_order_json(o) order by o.created_at desc), '[]'::jsonb) from (select * from public.pm_sale_orders order by created_at desc limit 2000) o);
end; $$;

-- A search looks at every date: delivery, order, PO, customer, invoice, vehicle, transport or one serial.
create or replace function public.pm_delivery_list(p_from date, p_to date, p_search text) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare q text := nullif(btrim(p_search), '');
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  return (select coalesce(jsonb_agg(x.j order by x.first, x.at desc), '[]'::jsonb) from (
    select d.created_at as at, case when d.status = 'loading' then 0 else 1 end as first, to_jsonb(d) || jsonb_build_object('order_no', o.order_no, 'po_number', o.po_number, 'customer', o.customer,
      'brand', b.name, 'product', p.name, 'model', m.model_number, 'qty', coalesce((select sum(i.qty) from public.pm_delivery_items i where i.delivery_id = d.id), 0)) as j
    from public.pm_deliveries d join public.pm_sale_orders o on o.id = d.order_id join public.pm_brands b on b.id = o.brand_id join public.pm_products p on p.id = o.product_id join public.pm_models m on m.id = o.model_id
    where case when q is not null then position(lower(q) in lower(concat_ws(' ', d.delivery_no, o.order_no, o.po_number, o.customer, d.invoice_no, d.vehicle_no, d.transport))) > 0
        or exists (select 1 from public.pm_delivery_items i where i.delivery_id = d.id and i.serials && array[upper(q), 'SN' || q])
      else d.status = 'loading' or ((p_from is null or (coalesce(d.delivered_at, d.created_at) at time zone 'Asia/Kolkata')::date >= p_from) and (p_to is null or (coalesce(d.delivered_at, d.created_at) at time zone 'Asia/Kolkata')::date <= p_to)) end
    order by first, d.created_at desc limit 500) x);
end; $$;

create or replace function public.pm_delivery_detail(p_id uuid) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  return (select to_jsonb(d) || jsonb_build_object('created_name', u.full_name, 'delivered_name', f.full_name, 'order', public.pm_order_json(o), 'items', coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id, 'kind', i.kind, 'older', i.older, 'qty', i.qty, 'label', i.label, 'labels', to_jsonb(case when i.older then i.serials[2:] else i.serials[cardinality(i.serials) / 2 + 1:] end), 'at', i.created_at) order by i.created_at desc)
    from public.pm_delivery_items i where i.delivery_id = d.id), '[]'::jsonb))
  from public.pm_deliveries d join public.pm_sale_orders o on o.id = d.order_id left join public.pm_user_profiles u on u.id = d.created_by left join public.pm_user_profiles f on f.id = d.delivered_by where d.id = p_id);
end; $$;

do $$ declare f text; begin
  foreach f in array array['pm_dispatch_access(text)','pm_dispatch_stock()','pm_save_sale_order(uuid,jsonb)','pm_close_sale_order(uuid,text)','pm_reopen_sale_order(uuid)','pm_create_delivery(uuid)','pm_update_delivery(uuid,jsonb)',
    'pm_delivery_scan(uuid,text,text,integer)','pm_delivery_remove_item(uuid)','pm_close_delivery(uuid)','pm_cancel_delivery(uuid,text)','pm_reopen_delivery(uuid)','pm_sale_order_list()','pm_delivery_list(date,date,text)','pm_delivery_detail(uuid)'] loop
    execute 'revoke all on function public.' || f || ' from public, anon'; execute 'grant execute on function public.' || f || ' to authenticated';
  end loop;
  foreach f in array array['pm_loading_delivery(uuid)','pm_order_used(uuid)','pm_next_number(text)','pm_order_json(public.pm_sale_orders)','pm_qr_start()'] loop
    execute 'revoke all on function public.' || f || ' from public, anon, authenticated';
  end loop;
end $$;
-- Stops the installation if a column that is needed has another name in this database.
do $$ begin
  perform h.plan_id, h.actual_qty from public.pm_hourly_production h limit 0;
  perform r.plan_id, r.hourly_production_id, r.status, r.serial_number from public.pm_rework_units r limit 0;
  perform p.brand_id, p.product_id, p.model_id, p.status from public.pm_production_plans p limit 0;
  perform s.serial_number, s.sn, s.scanned_at, s.production_plan_id, s.master_carton_id, s.target_plan_id from public.pm_target_serials s limit 0;
  perform c.serial_number, c.sn, c.packed_at, c.production_plan_id, c.target_plan_id from public.pm_master_cartons c limit 0;
  perform t.brand_name, t.product_name, t.model_number, t.units_per_carton from public.pm_target_plans t limit 0;
end $$;
commit;
notify pgrst, 'reload schema';
select 'Done: sale orders and deliveries are installed' as result;
