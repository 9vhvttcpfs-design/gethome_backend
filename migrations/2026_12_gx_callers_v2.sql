-- Cold callers v2. Run AFTER 2026_12_gx_callers.sql. Idempotent.
-- 1) Prospect categories for service businesses (movers, cleaners, fumigators), so callers can see who they are calling.
-- 2) Lowering a caller's quota now takes the extra waiting numbers back to the pool.

ALTER TABLE gx_prospects DROP CONSTRAINT IF EXISTS gx_prospects_category_check;
ALTER TABLE gx_prospects ADD CONSTRAINT gx_prospects_category_check
  CHECK (category IS NULL OR category IN ('independent_agent','established_agency','commercial_agent','residential_agent','property_consultant','moving_company','cleaning_company','fumigation_company','other'));

CREATE OR REPLACE FUNCTION gx_call_topup(p_caller UUID) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  v_quota INT; v_open INT; v_done INT; v_need INT; v_n INT;
  v_today DATE := (NOW() AT TIME ZONE 'Africa/Lagos')::DATE;
BEGIN
  SELECT daily_quota INTO v_quota FROM gx_callers WHERE id = p_caller AND active;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT count(*) INTO v_open FROM gx_call_assignments WHERE caller_id = p_caller AND status = 'pending';
  SELECT count(*) INTO v_done FROM gx_call_assignments WHERE caller_id = p_caller AND completed_date = v_today;
  v_need := v_quota - v_done - v_open;
  IF v_need < 0 THEN
    -- Quota was lowered: hand the newest surplus numbers back to the pool.
    DELETE FROM gx_call_assignments WHERE id IN (
      SELECT id FROM gx_call_assignments WHERE caller_id = p_caller AND status = 'pending'
       ORDER BY assigned_at DESC LIMIT -v_need);
    RETURN 0;
  END IF;
  IF v_need = 0 THEN RETURN 0; END IF;
  WITH picked AS (
    SELECT p.id FROM gx_prospects p
     WHERE gx_call_pool_where(p)
     ORDER BY p.created_at
     LIMIT v_need
     FOR UPDATE OF p SKIP LOCKED
  )
  INSERT INTO gx_call_assignments (caller_id, prospect_id, assigned_date)
  SELECT p_caller, id, v_today FROM picked
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END; $$;
REVOKE ALL ON FUNCTION gx_call_topup(UUID) FROM PUBLIC, anon, authenticated;
