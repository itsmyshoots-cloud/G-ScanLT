-- Product identity is maintained on Target Plans and inherited by Daily Production Plans.
alter table public.pm_target_plans
  add column if not exists brand_name text,
  add column if not exists product_name text,
  add column if not exists model_number text;
