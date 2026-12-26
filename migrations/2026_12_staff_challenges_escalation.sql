-- Lets an SA escalate a GHA's challenge to GetHome admin.
alter table staff_challenges add column if not exists escalation_note text;
alter table staff_challenges add column if not exists escalated_at timestamptz;
