-- Cold callers v5. Run AFTER 2026_12_gx_callers_v4.sql. Idempotent.
-- 1) A call-back goes back onto the caller's list on the day it is due.
-- 2) "Not interested" on a call marks the prospect lost and stops their emails (this also fixes past calls).
-- 3) Quiet prospects (3 unanswered calls) get one more try 30 days after the last one.

ALTER TABLE gx_call_assignments ADD COLUMN IF NOT EXISTS is_callback BOOLEAN NOT NULL DEFAULT FALSE;

-- Past "not interested" calls.
UPDATE gx_prospects p SET stage = 'lost', lost_reason = 'not interested (call)'
 WHERE p.stage NOT IN ('applied','approved','subscribed','lost')
   AND EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.outcome = 'answered_not_interested');
UPDATE gx_sequence_enrollments e SET status = 'stopped', stop_reason = 'reply', next_send_at = NULL
 WHERE e.status = 'active'
   AND EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = e.prospect_id AND a.outcome = 'answered_not_interested');
UPDATE gx_messages m SET status = 'cancelled', last_error = 'stopped: not interested (call)'
 WHERE m.status IN ('draft','pending_approval','approved','queued')
   AND EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = m.prospect_id AND a.outcome = 'answered_not_interested');

CREATE OR REPLACE FUNCTION gx_call_pool_where(p gx_prospects) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p.phone IS NOT NULL
     AND NOT p.do_not_contact
     AND p.stage NOT IN ('applied','approved','subscribed','lost')
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done'
                       AND a.outcome IN ('answered_interested','answered_not_interested','callback','wrong_number','do_not_call'))
     -- up to 3 calls, 3 days apart; then one last try 30 days later
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done') < 4
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '3 days')
     AND NOT ((SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done') = 3
              AND EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '30 days'))
$$;

CREATE OR REPLACE FUNCTION gx_call_topup(p_caller UUID) RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  v_quota INT; v_open INT; v_done INT; v_need INT; v_n INT; v_back INT;
  v_today DATE := (NOW() AT TIME ZONE 'Africa/Lagos')::DATE;
BEGIN
  SELECT daily_quota INTO v_quota FROM gx_callers WHERE id = p_caller AND active;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Uncalled for more than 2 days: back to the pool.
  UPDATE gx_call_assignments SET status = 'released', released_at = NOW()
   WHERE caller_id = p_caller AND status = 'pending' AND assigned_at < NOW() - INTERVAL '2 days';

  -- Call-backs due today (or overdue) go to the caller who was asked to call back, or to anyone if that caller
  -- is no longer active. An unanswered call-back is tried again the next day, up to 3 times.
  INSERT INTO gx_call_assignments (caller_id, prospect_id, assigned_date, assigned_at, is_callback)
  SELECT p_caller, p.id, v_today, NOW() - INTERVAL '1 day', TRUE
    FROM gx_prospects p
    JOIN LATERAL (SELECT a.caller_id, a.completed_at FROM gx_call_assignments a
                   WHERE a.prospect_id = p.id AND a.outcome = 'callback' ORDER BY a.completed_at DESC LIMIT 1) cb ON TRUE
   WHERE p.next_follow_up IS NOT NULL
     AND (p.next_follow_up AT TIME ZONE 'Africa/Lagos')::DATE <= v_today
     AND p.phone IS NOT NULL AND NOT p.do_not_contact
     AND p.stage NOT IN ('applied','approved','subscribed','lost')
     AND (cb.caller_id = p_caller OR NOT EXISTS (SELECT 1 FROM gx_callers c WHERE c.id = cb.caller_id AND c.active))
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done' AND a.completed_at > cb.completed_at
                       AND a.outcome NOT IN ('callback','no_answer','busy','voicemail'))
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done' AND a.completed_at > cb.completed_at) < 3
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > cb.completed_at
                       AND a.completed_date = v_today)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_back = ROW_COUNT;

  SELECT count(*) INTO v_open FROM gx_call_assignments WHERE caller_id = p_caller AND status = 'pending';
  SELECT count(*) INTO v_done FROM gx_call_assignments WHERE caller_id = p_caller AND completed_date = v_today;
  v_need := v_quota - v_done - v_open;
  IF v_need < 0 THEN
    -- Over quota: hand the newest surplus numbers back to the pool (never a call-back).
    DELETE FROM gx_call_assignments WHERE id IN (
      SELECT id FROM gx_call_assignments WHERE caller_id = p_caller AND status = 'pending' AND NOT is_callback
       ORDER BY assigned_at DESC LIMIT -v_need);
    RETURN v_back;
  END IF;
  IF v_need = 0 THEN RETURN v_back; END IF;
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
  RETURN v_n + v_back;
END; $$;
REVOKE ALL ON FUNCTION gx_call_pool_where(gx_prospects) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_topup(UUID)              FROM PUBLIC, anon, authenticated;
