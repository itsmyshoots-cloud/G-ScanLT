-- Target Plan QR serials expire two calendar months after the parent Target Plan was created.
-- Scanned serials remain permanent historical records; all unscanned serials become outdated.
create or replace function public.pm_guard_target_serial_expiry()
returns trigger
language plpgsql
security invoker
set search_path=public
as $$
declare
  v_created_at timestamptz;
begin
  if new.production_plan_id is not null
     and new.scanned_at is null
     and (tg_op = 'INSERT' or old.production_plan_id is distinct from new.production_plan_id) then
    select created_at into v_created_at
    from public.pm_target_plans
    where id = new.target_plan_id;
    if v_created_at is null then raise exception 'Target Plan not found'; end if;
    if now() >= v_created_at + interval '2 months' then
      raise exception 'Target Plan expired: unscanned serials are outdated after two months. Upload replacement QR serials to this Target Plan.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists pm_target_serial_expiry_guard on public.pm_target_serials;
create trigger pm_target_serial_expiry_guard
before insert or update of production_plan_id on public.pm_target_serials
for each row execute function public.pm_guard_target_serial_expiry();
create or replace function public.pm_scan_target_serial(p_serial_number text,p_production_plan_id uuid)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare
 v_serial public.pm_target_serials%rowtype;
 v_plan public.pm_production_plans%rowtype;
 v_target_created_at timestamptz;
begin
 if auth.uid() is null then raise exception 'Sign in required'; end if;
 if not pm_has_tab('operator') then raise exception 'Operator access required'; end if;
 select * into v_plan from public.pm_production_plans where id=p_production_plan_id;
 if not found or v_plan.status <> 'published' then raise exception 'Selected production plan is not published'; end if;
 select s.* into v_serial from public.pm_target_serials s
 where upper(s.serial_number)=upper(trim(p_serial_number)) for update;
 if not found then raise exception 'Serial number is not present in an imported Target Plan'; end if;
 select created_at into v_target_created_at from public.pm_target_plans where id=v_serial.target_plan_id;
 if v_target_created_at is null then raise exception 'Target Plan not found'; end if;
 if v_serial.scanned_at is null and now() >= v_target_created_at + interval '2 months' then
   raise exception 'Target Plan expired: this unscanned serial is outdated. Upload replacement QR serials to the Target Plan.';
 end if;
 if v_serial.production_plan_id is distinct from p_production_plan_id then raise exception 'Serial number is not allocated to this Daily Production Plan'; end if;
 if v_serial.scanned_at is not null then raise exception 'Duplicate scan: this serial number has already been recorded'; end if;
 update public.pm_target_serials set scanned_at=now(),scanned_by=auth.uid() where id=v_serial.id returning * into v_serial;
 return jsonb_build_object('success',true,'serial_number',v_serial.serial_number,'scanned_at',v_serial.scanned_at,'production_plan_id',v_serial.production_plan_id);
end; $$;
grant execute on function public.pm_scan_target_serial(text,uuid) to authenticated;
