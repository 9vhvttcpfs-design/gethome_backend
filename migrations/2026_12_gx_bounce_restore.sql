-- Prospects who were marked do-not-contact ONLY because an email bounced can be called again.
-- The bounced address stays on the suppression list, so it is never emailed. Idempotent.
UPDATE gx_prospects p SET do_not_contact = FALSE
 WHERE p.do_not_contact AND p.phone IS NOT NULL
   AND EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.value = p.email AND s.reason = 'bounce')
   -- leave alone anyone who unsubscribed, complained, was blocked by an admin or asked not to be called
   AND NOT EXISTS (SELECT 1 FROM gx_suppressions s WHERE s.reason IS DISTINCT FROM 'bounce'
                     AND (s.value IN (p.email, p.phone, '+' || p.phone)
                          OR s.value IN (SELECT c.value FROM gx_prospect_contacts c WHERE c.prospect_id = p.id)))
   AND NOT EXISTS (SELECT 1 FROM gx_consent_records r WHERE r.prospect_id = p.id AND r.event = 'withdrawn')
   AND NOT EXISTS (SELECT 1 FROM gx_call_assignments a WHERE a.prospect_id = p.id AND a.outcome = 'do_not_call')
   AND NOT EXISTS (SELECT 1 FROM gx_prospect_activity x WHERE x.prospect_id = p.id AND x.activity IN ('opted_out','reply_unsubscribe'))
RETURNING p.name, p.phone;
