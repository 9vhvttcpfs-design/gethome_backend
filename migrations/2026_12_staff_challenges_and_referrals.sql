-- Challenges a GHA raises to their SA, and which SA referred a service provider.

create table if not exists staff_challenges (
  id uuid primary key default gen_random_uuid(),
  gha_id uuid not null,
  sa_id uuid,
  title text not null,
  details text,
  status text not null default 'open',          -- open | resolved
  resolution_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index if not exists staff_challenges_sa_idx on staff_challenges (sa_id, status);
create index if not exists staff_challenges_gha_idx on staff_challenges (gha_id);

alter table svc_providers add column if not exists referred_by_sa uuid;
