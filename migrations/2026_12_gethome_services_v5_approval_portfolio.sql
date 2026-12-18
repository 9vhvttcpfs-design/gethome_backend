-- GetHome Services v5: (1) admin approves each service a provider offers, (2) providers can show photos of their work.
-- Run AFTER 2026_12_gethome_services_v4_quote_categories.sql. Idempotent.

-- 1) Per-service approval. Every service a provider already offers stays approved; new ones start pending.
alter table svc_provider_services add column if not exists approval_status text not null default 'approved';
alter table svc_provider_services add column if not exists review_note text;
alter table svc_provider_services add column if not exists reviewed_at timestamptz;
alter table svc_provider_services alter column approval_status set default 'pending';
alter table svc_provider_services drop constraint if exists svc_provider_services_approval_check;
alter table svc_provider_services add constraint svc_provider_services_approval_check check (approval_status in ('pending','approved','rejected'));
create index if not exists idx_svc_provider_services_pending on svc_provider_services (approval_status) where approval_status <> 'approved';

-- 2) Work photos (optional). Files live in the private service-files bucket; customers get short-lived signed links.
create table if not exists svc_provider_portfolio (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  file_path text not null,
  caption text,
  sort int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists idx_svc_portfolio_provider on svc_provider_portfolio (provider_id, sort);
alter table svc_provider_portfolio enable row level security;
