-- The frontend exposes Target Plans as a separate permission tab.
-- Include it in the profile constraint so admins can actually assign that tab.
alter table public.pm_user_profiles
  drop constraint if exists pm_user_profiles_allowed_tabs_check;

alter table public.pm_user_profiles
  add constraint pm_user_profiles_allowed_tabs_check
  check (allowed_tabs <@ array['overview','plans','targetPlans','operator','reports','rework']::text[]);
