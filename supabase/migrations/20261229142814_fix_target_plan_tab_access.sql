-- Keep Target Plans permissions aligned with the dedicated Target Plans workspace tab.
-- Existing Production Plans, Operator and Reports access remains unchanged.

drop policy if exists pm_target_plans_read on public.pm_target_plans;
create policy pm_target_plans_read
on public.pm_target_plans
for select to authenticated
using (
  pm_has_tab('targetPlans')
  or pm_has_tab('plans')
  or pm_has_tab('operator')
  or pm_has_tab('reports')
);

drop policy if exists pm_target_plans_insert on public.pm_target_plans;
create policy pm_target_plans_insert
on public.pm_target_plans
for insert to authenticated
with check (
  pm_current_role() in ('admin','supervisor')
  and (pm_has_tab('targetPlans') or pm_has_tab('plans'))
  and created_by = auth.uid()
);

drop policy if exists pm_target_plans_update on public.pm_target_plans;
create policy pm_target_plans_update
on public.pm_target_plans
for update to authenticated
using (
  pm_is_super_admin()
  or (pm_current_role() = 'admin' and (pm_has_tab('targetPlans') or pm_has_tab('plans')))
)
with check (
  pm_is_super_admin()
  or (pm_current_role() = 'admin' and (pm_has_tab('targetPlans') or pm_has_tab('plans')))
);

drop policy if exists pm_target_plans_delete on public.pm_target_plans;
create policy pm_target_plans_delete
on public.pm_target_plans
for delete to authenticated
using (
  pm_is_super_admin()
  or (pm_current_role() = 'admin' and (pm_has_tab('targetPlans') or pm_has_tab('plans')))
);

drop policy if exists pm_target_serials_read on public.pm_target_serials;
create policy pm_target_serials_read
on public.pm_target_serials
for select to authenticated
using (
  pm_has_tab('targetPlans')
  or pm_has_tab('plans')
  or pm_has_tab('operator')
  or pm_has_tab('reports')
);

drop policy if exists pm_target_serials_insert on public.pm_target_serials;
create policy pm_target_serials_insert
on public.pm_target_serials
for insert to authenticated
with check (
  pm_current_role() in ('admin','supervisor')
  and (pm_has_tab('targetPlans') or pm_has_tab('plans'))
);

drop policy if exists pm_target_serials_update on public.pm_target_serials;
create policy pm_target_serials_update
on public.pm_target_serials
for update to authenticated
using (
  pm_current_role() in ('admin','supervisor')
  and (pm_has_tab('targetPlans') or pm_has_tab('plans'))
)
with check (
  pm_current_role() in ('admin','supervisor')
  and (pm_has_tab('targetPlans') or pm_has_tab('plans'))
);
