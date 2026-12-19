-- Cold callers v4. Run AFTER 2026_12_gx_callers_v3.sql. Idempotent.
-- Every prospect with a phone number is available for cold calling, whatever its email stage (new, emailed by Autopilot,
-- replied...). Only prospects who already registered (applied, approved, subscribed) or were marked lost are left out.
-- Other v3 rules still apply: not do-not-contact, not suppressed, not already assigned, max 3 finished calls,
-- and no more calls once a final outcome (interested, not interested, callback, wrong number, do not call) is recorded.

-- Backfill: prospects whose phone was found later (kept only as a contact) get it copied onto the prospect,
-- unless another prospect already holds that number.
UPDATE gx_prospects p SET phone = c.value
  FROM (SELECT DISTINCT ON (prospect_id) prospect_id, value FROM gx_prospect_contacts
         WHERE channel <> 'email' ORDER BY prospect_id, is_primary DESC, created_at) c
 WHERE c.prospect_id = p.id AND p.phone IS NULL
   AND NOT EXISTS (SELECT 1 FROM gx_prospects o WHERE o.phone = c.value);

CREATE OR REPLACE FUNCTION gx_call_pool_where(p gx_prospects) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT p.phone IS NOT NULL
     AND NOT p.do_not_contact
     AND p.stage NOT IN ('applied','approved','subscribed','lost')
     AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value IN (p.phone, '+' || p.phone))
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'pending')
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done'
                       AND a.outcome IN ('answered_interested','answered_not_interested','callback','wrong_number','do_not_call'))
     AND (SELECT count(*) FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.status = 'done') < 3
     AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.completed_at > NOW() - INTERVAL '3 days')
$$;
REVOKE ALL ON FUNCTION gx_call_pool_where(gx_prospects) FROM PUBLIC, anon, authenticated;
