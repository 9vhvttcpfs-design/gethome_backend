-- Prospect categories for GetHome Services providers (movers, cleaners, fumigators, decorators, security installers, solar installers).
-- Run AFTER 2026_12_gx_outreach_core.sql (and replaces the category list from 2026_12_gx_callers_v2.sql). Idempotent.
ALTER TABLE gx_prospects DROP CONSTRAINT IF EXISTS gx_prospects_category_check;
ALTER TABLE gx_prospects ADD CONSTRAINT gx_prospects_category_check
  CHECK (category IS NULL OR category IN ('independent_agent','established_agency','commercial_agent','residential_agent','property_consultant',
    'moving_company','cleaning_company','fumigation_company','interior_decor_company','security_company','solar_company','other'));
