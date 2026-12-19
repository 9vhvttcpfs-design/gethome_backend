-- Cold callers v4. Run AFTER 2026_12_gx_callers_v3.sql. Idempotent.
-- Prospects that have been emailed (stage 'contacted', e.g. by Autopilot) stay in the call pool, so service
-- providers and agents found by discovery can still be phoned. All other pool rules from v3 still apply:
-- phone required, not do-not-contact, not suppressed, not already assigned, max 3 finished calls,
-- and no further calls once a final outcome (interested, not interested, callback, wrong number, do not call) is recorded.
-- Prospects who replied, applied, subscribed or were marked lost remain excluded.
CREATE OR REPLACE FUNCTION gx_call_pool_where(p gx_prospects) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p.phone IS NOT NULL
     AND NOT p.do_not_contact
     AND p.stage IN ('new','qualified','permission_obtained','campaign_ready','contacted')
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done'
                       AND a.outcome IN ('answered_interested','answered_not_interested','callback','wrong_number','do_not_call'))
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done') < 3
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '3 days')
$$;
REVOKE ALL ON FUNCTION gx_call_pool_where(gx_prospects) FROM PUBLIC, anon, authenticated;
