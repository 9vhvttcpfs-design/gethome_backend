-- Admin decisions on name mismatches between what a user typed and what Prembly returned (NIMC / CAC).
-- status: correction_requested (user must fix) | accepted (admin accepted the difference, with a reason).
-- snapshot = normalised "typed name|verified name" at the time; an acceptance only counts while both names are unchanged.
-- Run once in the Supabase SQL editor. Safe to re-run.

CREATE TABLE IF NOT EXISTS identity_reviews (
  subject_type text NOT NULL CHECK (subject_type IN ('agent', 'provider')),
  subject_id   uuid NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('nin', 'cac')),
  status       text NOT NULL CHECK (status IN ('correction_requested', 'accepted')),
  note         text,
  snapshot     text,
  reviewed_by  uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subject_type, subject_id, kind)
);

ALTER TABLE identity_reviews ENABLE ROW LEVEL SECURITY; -- service role only
