-- Records that a customer / provider read and accepted the safety notice for a booking.
-- Until a side has accepted, the API withholds the other party's phone number (and, for providers, the customer's address).
-- Run once in the Supabase SQL editor. Safe to re-run. Until it is run the gate is OFF (nothing is withheld).

CREATE TABLE IF NOT EXISTS svc_safety_acks (
  booking_id  uuid NOT NULL,
  role        text NOT NULL CHECK (role IN ('customer', 'provider')),
  user_id     uuid NOT NULL,
  version     text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT now(),
  ip          text,
  PRIMARY KEY (booking_id, role)
);

ALTER TABLE svc_safety_acks ENABLE ROW LEVEL SECURITY; -- service role only
