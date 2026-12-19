-- Service Agents can recruit GHAs: allow a 'gha' prospect type.
ALTER TABLE gx_prospects DROP CONSTRAINT IF EXISTS gx_prospects_type_check;
ALTER TABLE gx_prospects ADD CONSTRAINT gx_prospects_type_check CHECK (type IN ('agent','agency','gha'));
