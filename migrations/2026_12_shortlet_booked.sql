-- Shortlet "Booked" marker: the agent who listed a shortlet can mark it booked (customers see "Booked") and unmark it.
-- Idempotent. Existing listings default to not booked.
ALTER TABLE properties ADD COLUMN IF NOT EXISTS is_booked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE properties ADD COLUMN IF NOT EXISTS booked_at TIMESTAMPTZ;
