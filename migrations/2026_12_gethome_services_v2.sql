-- GetHome Services v2: customer service fee, booking contact details, geographic indexes.
-- Run once in the Supabase SQL editor AFTER 2026_12_gethome_services.sql. Safe to re-run.

alter table svc_bookings
  add column if not exists booking_fee   numeric(12,2) not null default 0,   -- service fee charged on top of the job price
  add column if not exists contact_name  text,                               -- who the provider should ask for
  add column if not exists contact_phone text;                               -- shown to the provider only after payment

alter table svc_commissions
  add column if not exists booking_fee numeric(12,2) not null default 0;     -- GetHome's service fee kept on this booking

-- Location matching and the nearby-providers radar read coordinates.
create index if not exists idx_svc_areas_geo on svc_provider_areas (lat, lng);
create index if not exists idx_svc_providers_base_geo on svc_providers (base_lat, base_lng);

-- Service fee in naira added to every booking (0 = no fee). Change it in Admin > GetHome Services > Configuration.
insert into app_settings (setting_key, setting_value) values ('svc_booking_fee', '0')
on conflict (setting_key) do nothing;
