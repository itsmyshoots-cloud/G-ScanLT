-- Persist shift-level manpower on each production plan.
-- Existing plans remain NULL because historical manpower was not captured.
ALTER TABLE public.pm_production_plans
  ADD COLUMN IF NOT EXISTS manpower_count integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pm_production_plans_manpower_count_check'
      AND conrelid = 'public.pm_production_plans'::regclass
  ) THEN
    ALTER TABLE public.pm_production_plans
      ADD CONSTRAINT pm_production_plans_manpower_count_check
      CHECK (manpower_count IS NULL OR manpower_count > 0);
  END IF;
END
$$;

-- New signature adds p_manpower_count. The previous signature is retained
-- temporarily so already-open clients using the previous app release continue
-- to work while the frontend deployment rolls out.
CREATE OR REPLACE FUNCTION public.pm_save_production_plan_v2(p_plan_id uuid, p_plan_date date, p_shift text, p_line text, p_brand_name text, p_product_name text, p_model_number text, p_planned_qty integer, p_start_time time without time zone, p_end_time time without time zone, p_supervisor_name text, p_manpower_count integer, p_hour_targets jsonb, p_break_times jsonb DEFAULT '[]'::jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  v_brand_id uuid;
  v_product_id uuid;
  v_model_id uuid;
  v_plan_id uuid;
  v_count integer;
  v_sum integer;
  v_break_count integer;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication is required';
  END IF;

  IF public.pm_current_role() NOT IN ('admin','supervisor')
     OR NOT public.pm_has_tab('plans') THEN
    RAISE EXCEPTION 'Production Plans permission is required';
  END IF;

  IF NULLIF(btrim(p_brand_name),'') IS NULL
     OR NULLIF(btrim(p_product_name),'') IS NULL
     OR NULLIF(btrim(p_model_number),'') IS NULL THEN
    RAISE EXCEPTION 'Brand, product and model are all required';
  END IF;

  IF p_manpower_count IS NULL OR p_manpower_count <= 0 THEN
    RAISE EXCEPTION 'Manpower count must be at least one person';
  END IF;

  IF p_planned_qty IS NULL OR p_planned_qty <= 0 THEN
    RAISE EXCEPTION 'Planned quantity must be greater than zero';
  END IF;

  IF p_start_time IS NULL OR p_end_time IS NULL OR p_end_time <= p_start_time THEN
    RAISE EXCEPTION 'End time must be later than start time';
  END IF;

  IF jsonb_typeof(p_hour_targets) <> 'array' THEN
    RAISE EXCEPTION 'Hourly targets are required';
  END IF;

  IF p_break_times IS NULL THEN
    p_break_times := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_break_times) <> 'array' THEN
    RAISE EXCEPTION 'Break timings must be an array';
  END IF;

  SELECT count(*)
    INTO v_break_count
  FROM jsonb_to_recordset(p_break_times) AS b(start_time time, end_time time);

  IF v_break_count > 6 THEN
    RAISE EXCEPTION 'A plan can contain up to six break intervals';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM (
      SELECT
        start_time AS break_start,
        end_time AS break_end,
        lag(end_time) OVER (ORDER BY start_time) AS previous_end
      FROM jsonb_to_recordset(p_break_times) AS b(start_time time, end_time time)
    ) AS ordered_breaks
    WHERE break_start IS NULL
       OR break_end IS NULL
       OR break_start >= break_end
       OR break_start < p_start_time
       OR break_end > p_end_time
       OR (previous_end IS NOT NULL AND break_start < previous_end)
  ) THEN
    RAISE EXCEPTION 'Break timings must be within the shift and must not overlap';
  END IF;

  SELECT count(*), COALESCE(sum((item->>'planned_qty')::integer),0)
    INTO v_count, v_sum
  FROM jsonb_array_elements(p_hour_targets) AS items(item);

  IF v_count < 1 OR v_count > 24 THEN
    RAISE EXCEPTION 'A production plan must contain between 1 and 24 working intervals';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(p_hour_targets) AS items(item)
    WHERE COALESCE((item->>'planned_qty')::integer,-1) < 0
       OR NULLIF(btrim(item->>'hour_label'),'') IS NULL
  ) THEN
    RAISE EXCEPTION 'Hourly targets must have a label and non-negative quantity';
  END IF;

  IF v_sum <> p_planned_qty THEN
    RAISE EXCEPTION 'Hourly targets must add up to the total planned quantity';
  END IF;

  INSERT INTO public.pm_brands(name, created_by)
  VALUES (btrim(p_brand_name), auth.uid())
  ON CONFLICT DO NOTHING;

  SELECT id INTO v_brand_id
  FROM public.pm_brands
  WHERE lower(btrim(name)) = lower(btrim(p_brand_name))
  LIMIT 1;

  INSERT INTO public.pm_products(brand_id, name, created_by)
  VALUES (NULL, btrim(p_product_name), auth.uid())
  ON CONFLICT DO NOTHING;

  SELECT id INTO v_product_id
  FROM public.pm_products
  WHERE lower(btrim(name)) = lower(btrim(p_product_name))
  LIMIT 1;

  INSERT INTO public.pm_models(product_id, model_number, created_by)
  VALUES (NULL, btrim(p_model_number), auth.uid())
  ON CONFLICT DO NOTHING;

  SELECT id INTO v_model_id
  FROM public.pm_models
  WHERE lower(btrim(model_number)) = lower(btrim(p_model_number))
  LIMIT 1;

  IF v_brand_id IS NULL OR v_product_id IS NULL OR v_model_id IS NULL THEN
    RAISE EXCEPTION 'Unable to resolve the selected brand, product or model';
  END IF;

  IF p_plan_id IS NULL THEN
    INSERT INTO public.pm_production_plans(
      plan_date, shift, line, brand_id, product_id, model_id,
      planned_qty, start_time, end_time, break_times,
      supervisor_name, manpower_count, status, created_by
    )
    VALUES (
      p_plan_date, p_shift, p_line, v_brand_id, v_product_id, v_model_id,
      p_planned_qty, p_start_time, p_end_time, p_break_times,
      NULLIF(btrim(p_supervisor_name),''), p_manpower_count,
      'draft', auth.uid()
    )
    RETURNING id INTO v_plan_id;
  ELSE
    UPDATE public.pm_production_plans
    SET plan_date = p_plan_date,
        shift = p_shift,
        line = p_line,
        brand_id = v_brand_id,
        product_id = v_product_id,
        model_id = v_model_id,
        planned_qty = p_planned_qty,
        start_time = p_start_time,
        end_time = p_end_time,
        break_times = p_break_times,
        supervisor_name = NULLIF(btrim(p_supervisor_name),''),
        manpower_count = p_manpower_count
    WHERE id = p_plan_id AND status = 'draft'
    RETURNING id INTO v_plan_id;

    IF v_plan_id IS NULL THEN
      RAISE EXCEPTION 'Draft plan not found or you do not have permission to edit it';
    END IF;

    DELETE FROM public.pm_plan_hour_targets
    WHERE plan_id = v_plan_id;
  END IF;

  INSERT INTO public.pm_plan_hour_targets(plan_id, hour_index, hour_label, planned_qty)
  SELECT
    v_plan_id,
    (items.ordinality - 1)::smallint,
    items.item->>'hour_label',
    (items.item->>'planned_qty')::integer
  FROM jsonb_array_elements(p_hour_targets) WITH ORDINALITY AS items(item, ordinality)
  ORDER BY items.ordinality;

  RETURN v_plan_id;
END;
$function$


REVOKE ALL ON FUNCTION public.pm_save_production_plan_v2(
  uuid, date, text, text, text, text, text, integer,
  time without time zone, time without time zone, text, integer, jsonb, jsonb
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.pm_save_production_plan_v2(
  uuid, date, text, text, text, text, text, integer,
  time without time zone, time without time zone, text, integer, jsonb, jsonb
) TO authenticated, service_role;
