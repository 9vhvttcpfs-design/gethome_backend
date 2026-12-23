-- Service Agents submit a weekly activity and performance report.
CREATE TABLE IF NOT EXISTS sa_weekly_reports (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sa_id               UUID NOT NULL REFERENCES service_agents(id) ON DELETE CASCADE,
  week_start          DATE NOT NULL,
  customers_found     INTEGER NOT NULL DEFAULT 0,
  properties_found    INTEGER NOT NULL DEFAULT 0,
  providers_onboarded INTEGER NOT NULL DEFAULT 0,
  ghas_recruited      INTEGER NOT NULL DEFAULT 0,
  gha_issues          TEXT,
  market_research     TEXT,
  customer_feedback   TEXT,
  summary             TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sa_id, week_start)
);
ALTER TABLE sa_weekly_reports ENABLE ROW LEVEL SECURITY;
