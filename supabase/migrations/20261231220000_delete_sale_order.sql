-- Lets a sale order be deleted while nothing of it is loaded or delivered.
-- An order that has cancelled deliveries keeps their history, so only the Super Admin can delete it.
-- Safe to run more than once. Installing it deletes nothing.
create or replace function public.pm_delete_sale_order(p_id uuid) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare o public.pm_sale_orders;
begin
  if not public.pm_dispatch_access('use') then raise exception 'You do not have access to dispatch'; end if;
  select * into o from public.pm_sale_orders where id = p_id for update;
  if not found then raise exception 'This sale order was already deleted'; end if;
  -- A vehicle that was opened but never loaded does not count.
  delete from public.pm_deliveries d where d.order_id = p_id and d.status = 'loading' and not exists (select 1 from public.pm_delivery_items i where i.delivery_id = d.id);
  if exists (select 1 from public.pm_deliveries where order_id = p_id and status <> 'cancelled') then
    raise exception '% has units loaded or delivered, so it cannot be deleted. Cancel its deliveries first.', o.order_no; end if;
  if exists (select 1 from public.pm_deliveries where order_id = p_id) and not public.pm_dispatch_access('super') then
    raise exception '% has cancelled deliveries on record. Only the Super Admin can delete it.', o.order_no; end if;
  delete from public.pm_deliveries where order_id = p_id;
  delete from public.pm_sale_orders where id = p_id;
end; $$;
revoke all on function public.pm_delete_sale_order(uuid) from public, anon;
grant execute on function public.pm_delete_sale_order(uuid) to authenticated;
-- The order list also tells whether cancelled deliveries exist.
create or replace function public.pm_order_json(o public.pm_sale_orders) returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select to_jsonb(o) || jsonb_build_object('brand', b.name, 'product', p.name, 'model', m.model_number, 'created_name', u.full_name,
    'loading', coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status = 'loading'), 0),
    'delivered', coalesce((select sum(i.qty) from public.pm_delivery_items i join public.pm_deliveries d on d.id = i.delivery_id where d.order_id = o.id and d.status = 'delivered'), 0),
    'deliveries', (select count(*) from public.pm_deliveries d where d.order_id = o.id and d.status <> 'cancelled'),
    'cancelled', (select count(*) from public.pm_deliveries d where d.order_id = o.id and d.status = 'cancelled'))
  from public.pm_brands b, public.pm_products p, public.pm_models m left join public.pm_user_profiles u on u.id = o.created_by where b.id = o.brand_id and p.id = o.product_id and m.id = o.model_id;
$$;
revoke all on function public.pm_order_json(public.pm_sale_orders) from public, anon, authenticated;
notify pgrst, 'reload schema';
select 'Done: sale orders can be deleted' as result;
