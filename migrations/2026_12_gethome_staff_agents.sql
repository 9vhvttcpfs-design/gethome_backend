-- GetHome staff agents: agents GetHome hires, listing under GetHome's own agency
-- (same RC number) and sharing the agency fee on sales. Run once in the Supabase SQL editor.

ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS is_gethome_staff   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS staff_of_agency_id uuid;

ALTER TABLE properties
  ADD COLUMN IF NOT EXISTS is_staff_sale               boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS staff_agent_id              uuid,
  ADD COLUMN IF NOT EXISTS staff_split_pct             numeric(5,2),
  ADD COLUMN IF NOT EXISTS staff_commission_amount     numeric(12,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS staff_commission_paid       boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS staff_commission_paid_at    timestamptz;

CREATE INDEX IF NOT EXISTS idx_properties_staff_agent ON properties (staff_agent_id) WHERE is_staff_sale;

-- Agent's share of the agency fee (admin can change it any time; each sale stores the % used).
INSERT INTO app_settings (setting_key, setting_value) VALUES ('gethome_staff_split_pct', '50')
ON CONFLICT (setting_key) DO NOTHING;
