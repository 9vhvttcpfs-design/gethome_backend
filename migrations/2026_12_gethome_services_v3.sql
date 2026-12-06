-- GetHome Services v3: per-provider route prices, extras, customer picks a provider by price.
-- Run AFTER 2026_12_gethome_services.sql and 2026_12_gethome_services_v2.sql. Safe to run more than once.

-- Extra charges a provider sets per service, e.g. {"electronics":2000,"stairs":1500,"heavy":5000}
alter table svc_provider_services add column if not exists extras jsonb not null default '{}'::jsonb;

-- A mover's own price for a specific route (pickup area -> destination area), optionally for one vehicle type.
create table if not exists svc_provider_routes (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  from_area text not null,
  to_area text not null,
  vehicle_type text,
  price numeric(12,2) not null check (price > 0),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists idx_svc_routes_provider on svc_provider_routes (provider_id);
alter table svc_provider_routes enable row level security;

-- The customer's chosen provider, and the pickup / destination area names used to match route prices.
-- preferred_provider_id is deliberately a plain uuid (no foreign key): a second foreign key from svc_bookings to
-- svc_providers would make every existing embedded query (svc_providers(...) inside svc_bookings) ambiguous.
alter table svc_bookings
  add column if not exists preferred_provider_id uuid,
  add column if not exists pickup_area text,
  add column if not exists dest_area text;
alter table svc_bookings drop constraint if exists svc_bookings_preferred_provider_id_fkey;   -- in case an earlier draft added it
