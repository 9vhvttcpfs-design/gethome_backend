-- Adds the "shortlet_host" prospect category. Run in the Supabase SQL editor BEFORE searching for shortlet hosts.
-- Replaces the list from 2026_12_gx_service_prospects.sql. Safe to run more than once.
ALTER TABLE gx_prospects DROP CONSTRAINT IF EXISTS gx_prospects_category_check;
ALTER TABLE gx_prospects ADD CONSTRAINT gx_prospects_category_check
  CHECK (category IS NULL OR category IN ('independent_agent','established_agency','commercial_agent','residential_agent','property_consultant',
    'moving_company','cleaning_company','fumigation_company','interior_decor_company','security_company','solar_company','shortlet_host','other'));
