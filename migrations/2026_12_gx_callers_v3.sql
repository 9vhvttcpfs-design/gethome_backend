-- Cold callers v3. Run AFTER 2026_12_gx_callers_v2.sql. Idempotent.
-- Numbers a caller has held for more than 2 days without calling go back to the pool, and are not
-- given straight back to the same caller. The history is kept (status 'released').

ALTER TABLE gx_call_assignments ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ;
ALTER TABLE gx_call_assignments DROP CONSTRAINT IF EXISTS gx_call_assignments_status_check;
ALTER TABLE gx_call_assignments ADD CONSTRAINT gx_call_assignments_status_check CHECK (status IN ('pending','done','released'));
ALTER TABLE gx_call_assignments DROP CONSTRAINT IF EXISTS gx_call_done_has_outcome;
ALTER TABLE gx_call_assignments ADD CONSTRAINT gx_call_done_has_outcome
  CHECK (status IN ('pending','released') OR (outcome IS NOT NULL AND completed_at IS NOT NULL AND completed_date IS NOT NULL));

-- Pool rule: released rows are not call attempts, so only finished calls count towards the 3-attempt limit.
CREATE OR REPLACE FUNCTION gx_call_pool_where(p gx_prospects) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p.phone IS NOT NULL
     AND NOT p.do_not_contact
     AND p.stage IN ('new','qualified','permission_obtained','campaign_ready')
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done'
                       AND a.outcome IN ('answered_interested','answered_not_interested','callback','wrong_number','do_not_call'))
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done') < 3
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '3 days')
$$;

CREATE OR REPLACE FUNCTION gx_call_topup(p_caller UUID) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  v_quota INT; v_open INT; v_done INT; v_need INT; v_n INT;
  v_today DATE := (NOW() AT TIME ZONE 'Africa/Lagos')::DATE;
BEGIN
  SELECT daily_quota INTO v_quota FROM gx_callers WHERE id = p_caller AND active;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Uncalled for more than 2 days: back to the pool.
  UPDATE gx_call_assignments SET status = 'released', released_at = NOW()
   WHERE caller_id = p_caller AND status = 'pending' AND assigned_at < NOW() - INTERVAL '2 days';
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
       AND NOT EXISTS (SELECT 1 FROM gx_call_assignments r WHERE r.prospect_id = p.id AND r.caller_id = p_caller
                          AND r.status = 'released' AND r.released_at > NOW() - INTERVAL '7 days')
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
REVOKE ALL ON FUNCTION gx_call_pool_where(gx_prospects) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_topup(UUID)              FROM PUBLIC, anon, authenticated;
