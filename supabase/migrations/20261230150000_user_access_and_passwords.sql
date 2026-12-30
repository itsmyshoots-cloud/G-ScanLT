-- G-ScanLT: 1. lets the super administrator give users the Target Plans tab
--           2. lets the super administrator set a new password for a user
-- Installing this changes no user and no password.
begin;
create extension if not exists pgcrypto with schema extensions;
alter table public.pm_user_profiles drop constraint if exists pm_user_profiles_allowed_tabs_check;
alter table public.pm_user_profiles add constraint pm_user_profiles_allowed_tabs_check
  check (allowed_tabs <@ array['overview','plans','targetPlans','operator','reports','rework']::text[]);
do $$
declare d text; changed text;
begin
  d := pg_get_functiondef('private.pm_admin_update_user_access(uuid,text,text,boolean,text[])'::regprocedure);
  if position('''targetPlans''' in d) = 0 then
    changed := regexp_replace(d, '''overview''\s*,\s*''plans''\s*,', '''overview'',''plans'',''targetPlans'',');
    if changed = d then raise exception 'The access function looks different from expected. Nothing was changed.'; end if;
    execute changed;
  end if;
end $$;

-- Super administrator only. The password is stored only in Supabase's own encrypted form.
create or replace function public.pm_admin_set_user_password(p_user_id uuid, p_password text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or public.pm_is_super_admin() is not true then
    raise exception 'Only the super administrator can change passwords'; end if;
  if p_password is null or length(p_password) < 8 then raise exception 'Use a password with at least 8 characters'; end if;
  if octet_length(p_password) > 72 then raise exception 'Use a password with at most 72 characters'; end if;
  if exists (select 1 from public.pm_user_profiles where id = p_user_id and is_super_admin) then
    raise exception 'The super administrator account is protected'; end if;
  if not exists (select 1 from public.pm_user_profiles where id = p_user_id) then raise exception 'User not found'; end if;
  update auth.users set encrypted_password = extensions.crypt(p_password, extensions.gen_salt('bf', 10)),
    email_confirmed_at = coalesce(email_confirmed_at, now()), recovery_token = '', updated_at = now()
    where id = p_user_id;
  if not found then raise exception 'User not found'; end if;
  -- Screens signed in with the old password have to sign in again.
  delete from auth.sessions where user_id = p_user_id;
end; $$;
revoke all on function public.pm_admin_set_user_password(uuid, text) from public, anon;
grant execute on function public.pm_admin_set_user_password(uuid, text) to authenticated;
commit;
notify pgrst, 'reload schema';
select case when position('''targetPlans''' in pg_get_functiondef('private.pm_admin_update_user_access(uuid,text,text,boolean,text[])'::regprocedure)) > 0
  
  and to_regprocedure('public.pm_admin_set_user_password(uuid,text)') is not null
  then 'Done: access and password changes can now be saved' else 'Not changed' end as result;
