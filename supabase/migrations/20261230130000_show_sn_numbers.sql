-- G-ScanLT: store the SN number from each QR label, so screens show SN instead of GM.
-- The GM number stays in the database as the unique key. Nothing is deleted. Safe to run more than once.
begin;

alter table public.pm_target_serials add column if not exists sn text;
alter table public.pm_master_cartons add column if not exists sn text;

-- Fill in the SN of products that are already uploaded. The PDF name holds the range, for example
-- "2988 - 4987", and labels are numbered in GM order. A PDF is filled in only when its range matches
-- its number of serials exactly.
with files as (
  select p.id as target_plan_id, trim(f.name) as name, f.n, count(*) over (partition by p.id) as files
  from public.pm_target_plans p, unnest(string_to_array(p.source_filename, ';')) with ordinality f(name, n)
), uploads as (
  select target_plan_id, created_at, dense_rank() over (partition by target_plan_id order by created_at) as n
  from (select distinct target_plan_id, created_at from public.pm_target_serials) x
), upload_count as (select target_plan_id, count(*) as uploads from uploads group by 1),
rows as (
  select s.id, s.target_plan_id, s.serial_number, f.n, f.name
  from public.pm_target_serials s
  join upload_count c using (target_plan_id)
  join uploads u on u.target_plan_id = s.target_plan_id and u.created_at = s.created_at
  join files f on f.target_plan_id = s.target_plan_id and ((f.files = 1) or (f.files = c.uploads and f.n = u.n))
), numbered as (
  select id, name, row_number() over w as pos, count(*) over (partition by target_plan_id, n) as total,
    substring(name from '-\s*(\d{1,9})\s*\.pdf$') as last_no, regexp_replace(name, '\s*-\s*\d+\s*\.pdf$', '', 'i') as before
  from rows window w as (partition by target_plan_id, n order by length(serial_number), upper(serial_number))
)
update public.pm_target_serials s set sn = 'SN' || (x.last_no::bigint - x.total + x.pos)
from numbered x
where s.id = x.id and s.sn is null and x.last_no is not null and x.last_no::bigint >= x.total
  and x.before ~ (case when x.last_no::bigint - x.total + 1 >= 1000 then '' else '(^|\D|0)' end || (x.last_no::bigint - x.total + 1) || '$');

-- A carton shows the range of the products inside it, as printed on its label: SN2988-2991.
with ordered as (
  select id, target_plan_id, serial_number, lead(serial_number) over (partition by target_plan_id order by length(serial_number), upper(serial_number)) as next_serial
  from public.pm_master_cartons
), inside as (
  select o.id, min(substring(s.sn from '\d+')::bigint) as a, max(substring(s.sn from '\d+')::bigint) as b, count(*) as n, count(s.sn) as named, t.units_per_carton as units
  from ordered o join public.pm_target_plans t on t.id = o.target_plan_id
  join public.pm_target_serials s on s.target_plan_id = o.target_plan_id
    and (length(s.serial_number), upper(s.serial_number)) > (length(o.serial_number), upper(o.serial_number))
    and (o.next_serial is null or (length(s.serial_number), upper(s.serial_number)) < (length(o.next_serial), upper(o.next_serial)))
  group by o.id, t.units_per_carton
)
update public.pm_master_cartons c set sn = 'SN' || i.a || case when i.b > i.a then '-' || i.b else '' end
from inside i where c.id = i.id and c.sn is null and i.named = i.n and i.n <= i.units and i.b - i.a + 1 = i.n;

-- Same as before, and also saves the SN of every product and carton.
create or replace function public.pm_create_carton_plan_with_sn(
  p_name text, p_brand text, p_product text, p_model text, p_units integer, p_product_file text, p_carton_file text,
  p_products text[], p_cartons text[], p_product_sns text[], p_carton_sns text[]
) returns uuid language plpgsql security invoker set search_path = public as $$
declare v_id uuid;
begin
  if p_units is null or p_units not between 2 and 500 then raise exception 'Enter how many products go in one carton'; end if;
  if coalesce(cardinality(p_products),0) = 0 or coalesce(cardinality(p_cartons),0) = 0 then raise exception 'Both product and master carton serials are required'; end if;
  if cardinality(p_cartons) < ceil(cardinality(p_products)::numeric / p_units) then raise exception 'There are not enough master cartons for these products'; end if;
  insert into public.pm_target_plans(name, brand_name, product_name, model_number, source_filename, master_source_filename, units_per_carton, total_serials, created_by)
  values (p_name, p_brand, p_product, p_model, p_product_file, p_carton_file, p_units, cardinality(p_products), auth.uid()) returning id into v_id;
  insert into public.pm_target_serials(target_plan_id, serial_number, sn) select v_id, x, n from unnest(p_products, p_product_sns) t(x, n);
  insert into public.pm_master_cartons(target_plan_id, serial_number, sn) select v_id, x, n from unnest(p_cartons, p_carton_sns) t(x, n);
  return v_id;
end; $$;
revoke all on function public.pm_create_carton_plan_with_sn(text,text,text,text,integer,text,text,text[],text[],text[],text[]) from public, anon;
grant execute on function public.pm_create_carton_plan_with_sn(text,text,text,text,integer,text,text,text[],text[],text[],text[]) to authenticated;

-- Hourly serial ranges in the reports use the SN too.
create or replace function public.pm_live_counts(p_plan_ids uuid[] default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null or not (pm_is_super_admin() or pm_has_tab('overview') or pm_has_tab('plans') or pm_has_tab('targetPlans')
      or pm_has_tab('operator') or pm_has_tab('reports') or pm_has_tab('rework')) then
    raise exception 'Access required'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_array(production_plan_id, slot, n, first_serial, last_serial)), '[]'::jsonb) from (
    select production_plan_id, floor(extract(epoch from scanned_at) / 300)::bigint * 300 as slot, count(*) as n,
      (array_agg(coalesce(sn, serial_number) order by length(serial_number), serial_number))[1] as first_serial,
      (array_agg(coalesce(sn, serial_number) order by length(serial_number) desc, serial_number desc))[1] as last_serial
    from public.pm_target_serials
    where scanned_at is not null and production_plan_id is not null
      and (p_plan_ids is null or production_plan_id = any (p_plan_ids))
    group by 1, 2) x);
end; $$;

commit;
notify pgrst, 'reload schema';

-- Result: every row should show 0 without an SN.
select p.name as target_plan, count(s.id) as products, count(*) filter (where s.id is not null and s.sn is null) as products_without_sn,
  min(s.sn) filter (where s.serial_number = f.first_serial) as first_sn, min(s.sn) filter (where s.serial_number = f.last_serial) as last_sn,
  (select count(*) from public.pm_master_cartons c where c.target_plan_id = p.id) as cartons,
  (select count(*) from public.pm_master_cartons c where c.target_plan_id = p.id and c.sn is null) as cartons_without_sn
from public.pm_target_plans p join public.pm_target_serials s on s.target_plan_id = p.id
join (select target_plan_id, (array_agg(serial_number order by length(serial_number), serial_number))[1] as first_serial,
  (array_agg(serial_number order by length(serial_number) desc, serial_number desc))[1] as last_serial from public.pm_target_serials group by 1) f on f.target_plan_id = p.id
group by p.id, p.name order by p.name;
