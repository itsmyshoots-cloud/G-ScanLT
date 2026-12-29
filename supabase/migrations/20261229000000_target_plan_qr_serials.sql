-- Target Plan QR serial registry. Additive migration; existing production tables are unchanged.
create table if not exists public.pm_target_plans (
 id uuid primary key default gen_random_uuid(), name text not null, source_filename text,
 status text not null default 'draft' check (status in ('draft','ready','archived')),
 total_serials integer not null default 0 check (total_serials >= 0),
 created_by uuid not null default auth.uid() references auth.users(id),
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.pm_target_serials (
 id uuid primary key default gen_random_uuid(),
 target_plan_id uuid not null references public.pm_target_plans(id) on delete cascade,
 serial_number text not null,
 production_plan_id uuid references public.pm_production_plans(id) on delete set null,
 scanned_at timestamptz, scanned_by uuid references auth.users(id),
 created_at timestamptz not null default now(),
 constraint pm_target_serials_serial_unique unique(serial_number),
 constraint pm_target_serials_target_plan_serial_unique unique(target_plan_id,serial_number)
);
create index if not exists pm_target_serials_daily_plan_idx on public.pm_target_serials(production_plan_id);
create index if not exists pm_target_serials_target_plan_idx on public.pm_target_serials(target_plan_id);
alter table public.pm_target_plans enable row level security;
alter table public.pm_target_serials enable row level security;
create policy pm_target_plans_read on public.pm_target_plans for select to authenticated using (pm_has_tab('plans') or pm_has_tab('operator') or pm_has_tab('reports'));
create policy pm_target_plans_insert on public.pm_target_plans for insert to authenticated with check (pm_current_role() in ('admin','supervisor') and pm_has_tab('plans') and created_by=auth.uid());
create policy pm_target_plans_update on public.pm_target_plans for update to authenticated using (pm_is_super_admin() or (pm_current_role()='admin' and pm_has_tab('plans'))) with check (pm_is_super_admin() or (pm_current_role()='admin' and pm_has_tab('plans')));
create policy pm_target_plans_delete on public.pm_target_plans for delete to authenticated using (pm_is_super_admin() or (pm_current_role()='admin' and pm_has_tab('plans')));
create policy pm_target_serials_read on public.pm_target_serials for select to authenticated using (pm_has_tab('plans') or pm_has_tab('operator') or pm_has_tab('reports'));
create policy pm_target_serials_insert on public.pm_target_serials for insert to authenticated with check (pm_current_role() in ('admin','supervisor') and pm_has_tab('plans'));
create policy pm_target_serials_update on public.pm_target_serials for update to authenticated using (pm_current_role() in ('admin','supervisor') and pm_has_tab('plans')) with check (pm_current_role() in ('admin','supervisor') and pm_has_tab('plans'));
create policy pm_target_serials_operator_scan on public.pm_target_serials for update to authenticated using (pm_current_role() in ('operator','supervisor','admin') and pm_has_tab('operator')) with check (pm_current_role() in ('operator','supervisor','admin') and pm_has_tab('operator'));
revoke update on public.pm_target_serials from authenticated;
grant select,insert,delete on public.pm_target_plans to authenticated;
grant select,insert on public.pm_target_serials to authenticated;
grant update(production_plan_id,scanned_at,scanned_by) on public.pm_target_serials to authenticated;
create or replace function public.pm_scan_target_serial(p_serial_number text,p_production_plan_id uuid)
returns jsonb language plpgsql security invoker set search_path=public as $$
declare v_serial public.pm_target_serials%rowtype; v_plan public.pm_production_plans%rowtype;
begin
 if auth.uid() is null then raise exception 'Sign in required'; end if;
 if not pm_has_tab('operator') then raise exception 'Operator access required'; end if;
 select * into v_plan from public.pm_production_plans where id=p_production_plan_id;
 if not found or v_plan.status <> 'published' then raise exception 'Selected production plan is not published'; end if;
 select * into v_serial from public.pm_target_serials where upper(serial_number)=upper(trim(p_serial_number)) for update;
 if not found then raise exception 'Serial number is not present in an imported Target Plan'; end if;
 if v_serial.production_plan_id is distinct from p_production_plan_id then raise exception 'Serial number is not allocated to this Daily Production Plan'; end if;
 if v_serial.scanned_at is not null then raise exception 'Duplicate scan: this serial number has already been recorded'; end if;
 update public.pm_target_serials set scanned_at=now(),scanned_by=auth.uid() where id=v_serial.id returning * into v_serial;
 return jsonb_build_object('success',true,'serial_number',v_serial.serial_number,'scanned_at',v_serial.scanned_at,'production_plan_id',v_serial.production_plan_id);
end; $$;
grant execute on function public.pm_scan_target_serial(text,uuid) to authenticated;