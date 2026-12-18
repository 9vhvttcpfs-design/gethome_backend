-- Cold callers: admin adds callers, each gets a daily quota of prospect numbers shared automatically,
-- logs every call outcome (and optionally uploads the recording). Run AFTER 2026_12_gx_outreach_core.sql.
-- Idempotent. RLS on, no policies (backend service key only).

CREATE TABLE IF NOT EXISTS gx_callers (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name     TEXT NOT NULL,
  email         TEXT NOT NULL,
  phone         TEXT,
  password_hash TEXT NOT NULL,
  daily_quota   INT  NOT NULL DEFAULT 30 CHECK (daily_quota BETWEEN 1 AND 500),
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  last_login_at TIMESTAMPTZ,
  created_by    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS gx_callers_email_uniq ON gx_callers(lower(email));
DROP TRIGGER IF EXISTS gx_callers_updated_at ON gx_callers;
CREATE TRIGGER gx_callers_updated_at BEFORE UPDATE ON gx_callers
  FOR EACH ROW EXECUTE FUNCTION gx_set_updated_at();

-- Caller sign-in sessions. Only a SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS gx_caller_sessions (
  token_hash TEXT PRIMARY KEY,
  caller_id  UUID NOT NULL REFERENCES gx_callers(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS gx_caller_sessions_caller_idx ON gx_caller_sessions(caller_id);

-- One row per prospect handed to a caller. 'pending' until the caller logs the outcome.
CREATE TABLE IF NOT EXISTS gx_call_assignments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  caller_id        UUID NOT NULL REFERENCES gx_callers(id) ON DELETE CASCADE,
  prospect_id      UUID NOT NULL REFERENCES gx_prospects(id) ON DELETE CASCADE,
  assigned_date    DATE NOT NULL,                       -- Africa/Lagos day it was handed out
  assigned_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done')),
  outcome          TEXT CHECK (outcome IN ('answered_interested','answered_not_interested','callback','no_answer','busy','voicemail','wrong_number','do_not_call')),
  notes            TEXT,
  call_started_at  TIMESTAMPTZ,
  duration_seconds INT CHECK (duration_seconds IS NULL OR duration_seconds BETWEEN 0 AND 14400),
  recording_path   TEXT,                                -- Supabase Storage path in the private call-recordings bucket
  completed_at     TIMESTAMPTZ,
  completed_date   DATE,                                -- Africa/Lagos day the call was logged
  CONSTRAINT gx_call_done_has_outcome CHECK (status = 'pending' OR (outcome IS NOT NULL AND completed_at IS NOT NULL AND completed_date IS NOT NULL))
);
-- A prospect can be pending with only one caller at a time.
CREATE UNIQUE INDEX IF NOT EXISTS gx_call_pending_prospect_uniq ON gx_call_assignments(prospect_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS gx_call_caller_open_idx ON gx_call_assignments(caller_id, status);
CREATE INDEX IF NOT EXISTS gx_call_caller_done_idx ON gx_call_assignments(caller_id, completed_date);
CREATE INDEX IF NOT EXISTS gx_call_prospect_idx    ON gx_call_assignments(prospect_id, completed_at DESC);

ALTER TABLE gx_callers          ENABLE ROW LEVEL SECURITY;
ALTER TABLE gx_caller_sessions  ENABLE ROW LEVEL SECURITY;
ALTER TABLE gx_call_assignments ENABLE ROW LEVEL SECURITY;

-- Prospects a caller may be given: has a phone, not opted out, not suppressed, still early in the pipeline,
-- nobody holds it, fewer than 3 attempts, no final answer yet, and the last attempt was 3+ days ago.
CREATE OR REPLACE FUNCTION gx_call_pool_where(p gx_prospects) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p.phone IS NOT NULL
     AND NOT p.do_not_contact
     AND p.stage IN ('new','qualified','permission_obtained','campaign_ready')
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done'
                       AND a.outcome IN ('answered_interested','answered_not_interested','callback','wrong_number','do_not_call'))
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id) < 3
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '3 days')
$$;

-- Tops one caller up so that (calls done today + calls still waiting) = their daily quota.
-- Safe to call as often as you like; SKIP LOCKED means two callers never receive the same number.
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
  IF v_need <= 0 THEN RETURN 0; END IF;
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

-- Tops up every active caller; returns how many numbers were handed out in total.
CREATE OR REPLACE FUNCTION gx_call_topup_all() RETURNS INT LANGUAGE plpgsql AS $$
DECLARE r RECORD; v_total INT := 0;
BEGIN
  FOR r IN SELECT id FROM gx_callers WHERE active ORDER BY created_at LOOP
    v_total := v_total + gx_call_topup(r.id);
  END LOOP;
  RETURN v_total;
END; $$;

-- How many numbers are still available to hand out.
CREATE OR REPLACE FUNCTION gx_call_pool_size() RETURNS INT LANGUAGE sql STABLE AS $$
  SELECT count(*)::INT FROM gx_prospects p WHERE gx_call_pool_where(p)
$$;

-- Per caller, per day totals (Africa/Lagos days) for the admin report.
CREATE OR REPLACE FUNCTION gx_call_report(p_days INT DEFAULT 14) RETURNS TABLE (
  caller_id UUID, day DATE, calls INT, answered INT, interested INT, talk_seconds INT, recordings INT
) LANGUAGE sql STABLE AS $$
  SELECT a.caller_id, a.completed_date, count(*)::INT,
         (count(*) FILTER (WHERE a.outcome IN ('answered_interested','answered_not_interested','callback')))::INT,
         (count(*) FILTER (WHERE a.outcome = 'answered_interested'))::INT,
         COALESCE(sum(a.duration_seconds), 0)::INT,
         count(a.recording_path)::INT
    FROM gx_call_assignments a
   WHERE a.status = 'done' AND a.completed_date >= (NOW() AT TIME ZONE 'Africa/Lagos')::DATE - GREATEST(p_days, 1)
   GROUP BY a.caller_id, a.completed_date
$$;

-- These are for the backend service key only; keep them off the public API.
REVOKE ALL ON FUNCTION gx_call_pool_where(gx_prospects) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_topup(UUID)              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_topup_all()              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_pool_size()              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION gx_call_report(INT)              FROM PUBLIC, anon, authenticated;
