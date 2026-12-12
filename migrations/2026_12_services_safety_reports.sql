-- Safety reports raised by a customer or provider about the other party on a booking.
-- Separate from svc_disputes: a safety report does NOT change the booking status or hold the payout; admins just see it first.
-- Run once in the Supabase SQL editor. Safe to re-run.

CREATE TABLE IF NOT EXISTS svc_safety_reports (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_id           uuid NOT NULL,
  reporter_id          uuid NOT NULL,
  reporter_role        text NOT NULL CHECK (reporter_role IN ('customer', 'provider')),
  reported_user_id     uuid NOT NULL,
  reported_provider_id uuid,
  category             text NOT NULL,
  details              text,
  photo_paths          text[] NOT NULL DEFAULT '{}',
  status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  admin_note           text,
  resolved_by          uuid,
  resolved_at          timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS svc_safety_reports_reported_idx ON svc_safety_reports (reported_user_id);
CREATE INDEX IF NOT EXISTS svc_safety_reports_status_idx ON svc_safety_reports (status, created_at DESC);

ALTER TABLE svc_safety_reports ENABLE ROW LEVEL SECURITY; -- service role only
