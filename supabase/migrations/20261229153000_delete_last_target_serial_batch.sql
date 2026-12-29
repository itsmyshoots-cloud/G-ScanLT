-- Lets a super administrator remove the most recently added QR PDF from a Target Plan.
-- Refuses if any serial in it is allocated or scanned, or if it is the plan's only PDF.
create or replace function public.pm_admin_delete_last_serial_batch(
  p_target_plan_id uuid,
  p_created_from timestamptz,
  p_expected_count integer
) returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total integer;
  v_used integer;
  v_remaining integer;
  v_deleted integer;
begin
  if auth.uid() is null or pm_is_super_admin() is not true then
    raise exception 'Super administrator access required';
  end if;
  perform 1 from public.pm_target_plans where id = p_target_plan_id for update;
  if not found then raise exception 'Target Plan not found'; end if;

  select count(*), count(*) filter (where production_plan_id is not null or scanned_at is not null)
    into v_total, v_used
    from public.pm_target_serials
   where target_plan_id = p_target_plan_id and created_at >= p_created_from;
  select count(*) into v_remaining
    from public.pm_target_serials
   where target_plan_id = p_target_plan_id and created_at < p_created_from;

  if v_total = 0 or v_total is distinct from p_expected_count then
    raise exception 'The serial list has changed. Refresh the page and try again.';
  end if;
  if v_used > 0 then
    raise exception '% serials from this PDF are already allocated or scanned, so it cannot be deleted.', v_used;
  end if;
  if v_remaining = 0 then
    raise exception 'This is the only PDF in the Target Plan. Delete the Target Plan instead.';
  end if;

  delete from public.pm_target_serials
   where target_plan_id = p_target_plan_id and created_at >= p_created_from
     and production_plan_id is null and scanned_at is null;
  get diagnostics v_deleted = row_count;
  if v_deleted <> p_expected_count then
    raise exception 'Some serials were used while deleting. Nothing was deleted.';
  end if;

  update public.pm_target_plans
     set total_serials = v_remaining,
         source_filename = regexp_replace(source_filename, ';[^;]*$', ''),
         updated_at = now()
   where id = p_target_plan_id;
  return v_deleted;
end;
$$;
revoke all on function public.pm_admin_delete_last_serial_batch(uuid, timestamptz, integer) from public, anon;
grant execute on function public.pm_admin_delete_last_serial_batch(uuid, timestamptz, integer) to authenticated;
notify pgrst, 'reload schema';
