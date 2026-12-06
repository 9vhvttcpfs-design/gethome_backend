-- GetHome Services: on-demand moving, cleaning and fumigation marketplace.
-- Run once in the Supabase SQL editor (staging first). Safe to re-run.
-- All access goes through the backend (service role). RLS is enabled with no policies on every
-- table, so the anon/authenticated keys can never read or write these tables directly.
-- Also create a PRIVATE storage bucket named  service-files  (Supabase > Storage) for documents and photos.

create extension if not exists pgcrypto;

-- ───────────── catalogue ─────────────
create table if not exists svc_categories (
  id text primary key, name text not null, description text, active boolean not null default true, sort int not null default 0
);
create table if not exists svc_subcategories (
  code text primary key, category_id text not null references svc_categories(id), name text not null,
  active boolean not null default true, sort int not null default 0
);
create table if not exists svc_vehicle_types (
  code text primary key, name text not null, rank int not null unique, capacity_kg int, capacity_m3 numeric(6,1),
  max_bedrooms int not null default 1, active boolean not null default true
);

-- ───────────── providers (one row per user per category; same GetHome login) ─────────────
create table if not exists svc_providers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  category_id text not null references svc_categories(id),
  business_name text, full_name text not null, phone text not null, email text,
  status text not null default 'pending' check (status in ('pending','under_review','verified','rejected','suspended')),
  status_note text,
  is_online boolean not null default false,
  base_city text, base_state text, base_lat double precision, base_lng double precision,
  team_size int not null default 1, max_jobs_per_day int not null default 1,
  equipment text, experience text, references_text text,
  safety_procedures text, approved_products text, prep_instructions text, business_reg_no text,
  id_type text, id_number text,
  bank_name text, bank_code text, account_number text, account_name text,
  rating_avg numeric(3,2) not null default 0, rating_count int not null default 0, jobs_completed int not null default 0,
  verified_at timestamptz, verified_by uuid,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (user_id, category_id)
);
create index if not exists idx_svc_providers_cat_status on svc_providers (category_id, status, is_online);

create table if not exists svc_provider_services (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  subcategory_code text not null references svc_subcategories(code),
  base_price numeric(12,2) not null default 0,   -- fixed starting price
  unit_price numeric(12,2) not null default 0,   -- per km (moving) / per room (cleaning, fumigation)
  quote_only boolean not null default false,     -- provider always quotes manually for this service
  active boolean not null default true,
  unique (provider_id, subcategory_code)
);
create table if not exists svc_provider_vehicles (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  vehicle_type text not null references svc_vehicle_types(code),
  plate_number text, capacity_kg int, length_m numeric(5,2), width_m numeric(5,2), height_m numeric(5,2),
  workers_available int not null default 2, insurance_details text,
  photo_paths text[] not null default '{}', doc_paths text[] not null default '{}',
  load_unload_fee numeric(12,2) not null default 0, extra_worker_fee numeric(12,2) not null default 0, packing_fee numeric(12,2) not null default 0,
  active boolean not null default true
);
create table if not exists svc_provider_areas (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  state text, city text, lat double precision, lng double precision, radius_km numeric(6,1) not null default 20
);
create index if not exists idx_svc_areas_provider on svc_provider_areas (provider_id);
create index if not exists idx_svc_areas_city on svc_provider_areas (lower(city));
create table if not exists svc_provider_availability (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  weekday int not null check (weekday between 0 and 6), start_time text not null default '08:00', end_time text not null default '18:00'
);
create table if not exists svc_provider_documents (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id) on delete cascade,
  doc_type text not null, file_path text not null,
  status text not null default 'pending' check (status in ('pending','approved','rejected')), note text,
  uploaded_at timestamptz not null default now(), reviewed_by uuid, reviewed_at timestamptz
);
create index if not exists idx_svc_docs_provider on svc_provider_documents (provider_id);

-- ───────────── bookings ─────────────
create table if not exists svc_bookings (
  id uuid primary key default gen_random_uuid(),
  ref text not null unique,
  customer_id uuid not null,
  category_id text not null references svc_categories(id),
  subcategory_code text references svc_subcategories(code),
  status text not null default 'REQUESTED' check (status in ('REQUESTED','MATCHING','PROVIDER_ACCEPTED','PAYMENT_PENDING','PAYMENT_CONFIRMED','PROVIDER_EN_ROUTE','IN_PROGRESS','COMPLETED','SETTLEMENT_PENDING','SETTLED','CANCELLED','REJECTED','DISPUTED','REFUNDED')),
  pricing_mode text not null default 'instant' check (pricing_mode in ('instant','quote')),
  state text, city text, address text, lat double precision, lng double precision,
  dest_address text, dest_lat double precision, dest_lng double precision, distance_km numeric(8,1),
  scheduled_date date not null, scheduled_time text,
  details jsonb not null default '{}'::jsonb,
  photo_paths text[] not null default '{}',
  estimate_low numeric(12,2), estimate_high numeric(12,2),
  agreed_amount numeric(12,2),
  provider_id uuid references svc_providers(id),
  vehicle_id uuid references svc_provider_vehicles(id),
  search_radius_km numeric(6,1), search_round int not null default 0, offer_expires_at timestamptz,
  start_code text, complete_code text,
  provider_completed_at timestamptz, customer_confirmed_at timestamptz, auto_confirm_at timestamptz,
  provider_lat double precision, provider_lng double precision, provider_loc_at timestamptz,
  completion_notes text, completion_photo_paths text[] not null default '{}', before_photo_paths text[] not null default '{}',
  safety_record jsonb,
  cancel_reason text, cancelled_by text, cancelled_at timestamptz,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists idx_svc_bookings_customer on svc_bookings (customer_id, created_at desc);
create index if not exists idx_svc_bookings_provider on svc_bookings (provider_id, status);
create index if not exists idx_svc_bookings_status on svc_bookings (status, category_id);

create table if not exists svc_booking_offers (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references svc_bookings(id) on delete cascade,
  provider_id uuid not null references svc_providers(id) on delete cascade,
  status text not null default 'offered' check (status in ('offered','accepted','rejected','expired','withdrawn','quoted')),
  distance_km numeric(8,1), proposed_amount numeric(12,2), vehicle_id uuid,
  round int not null default 1, expires_at timestamptz, responded_at timestamptz, created_at timestamptz not null default now(),
  unique (booking_id, provider_id)
);
create index if not exists idx_svc_offers_provider on svc_booking_offers (provider_id, status);

create table if not exists svc_booking_quotes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references svc_bookings(id) on delete cascade,
  provider_id uuid not null references svc_providers(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0), message text, eta text, vehicle_id uuid,
  status text not null default 'submitted' check (status in ('submitted','accepted','declined','expired')),
  created_at timestamptz not null default now(),
  unique (booking_id, provider_id)
);
create table if not exists svc_status_history (
  id bigserial primary key, booking_id uuid not null references svc_bookings(id) on delete cascade,
  from_status text, to_status text not null, actor_type text, actor_id uuid, note text, created_at timestamptz not null default now()
);
create index if not exists idx_svc_hist_booking on svc_status_history (booking_id);
create table if not exists svc_messages (
  id bigserial primary key, booking_id uuid not null references svc_bookings(id) on delete cascade,
  sender_id uuid not null, sender_role text not null check (sender_role in ('customer','provider','admin')),
  body text not null, created_at timestamptz not null default now()
);
create index if not exists idx_svc_msg_booking on svc_messages (booking_id, id);

-- ───────────── money ─────────────
create table if not exists svc_payments (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references svc_bookings(id),
  reference text not null unique, flw_tx_id text,
  amount numeric(12,2) not null, refunded_amount numeric(12,2) not null default 0,
  status text not null default 'pending' check (status in ('pending','paid','failed','refunded','partially_refunded')),
  paid_at timestamptz, created_at timestamptz not null default now()
);
create index if not exists idx_svc_payments_booking on svc_payments (booking_id);
create table if not exists svc_refunds (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references svc_bookings(id), payment_id uuid references svc_payments(id),
  amount numeric(12,2) not null check (amount > 0), reason text,
  status text not null default 'pending' check (status in ('pending','processed','failed')),
  flw_refund_id text, error text, created_by uuid, created_at timestamptz not null default now()
);
create table if not exists svc_payouts (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references svc_providers(id),
  amount numeric(12,2) not null check (amount > 0),
  status text not null default 'requested' check (status in ('requested','processing','paid','failed','rejected')),
  reference text not null unique, flw_transfer_id text,
  bank_name text, bank_code text, account_number text, account_name text,
  note text, requested_at timestamptz not null default now(), processed_at timestamptz, processed_by uuid
);
create table if not exists svc_commissions (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references svc_bookings(id),
  provider_id uuid not null references svc_providers(id),
  gross_amount numeric(12,2) not null, commission_pct numeric(5,2) not null,
  commission_amount numeric(12,2) not null, provider_amount numeric(12,2) not null,
  status text not null default 'held' check (status in ('held','earned','paid_out','reversed')),
  earned_at timestamptz, payout_id uuid references svc_payouts(id), created_at timestamptz not null default now()
);
create index if not exists idx_svc_comm_provider on svc_commissions (provider_id, status);

create table if not exists svc_reviews (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null unique references svc_bookings(id), provider_id uuid not null references svc_providers(id),
  customer_id uuid not null, rating int not null check (rating between 1 and 5), comment text, created_at timestamptz not null default now()
);
create table if not exists svc_disputes (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references svc_bookings(id), raised_by uuid not null, raised_by_role text not null,
  reason text not null, details text, photo_paths text[] not null default '{}',
  status text not null default 'open' check (status in ('open','resolved_refund','resolved_provider','resolved_split','closed')),
  resolution_note text, refund_amount numeric(12,2), resolved_by uuid, resolved_at timestamptz, created_at timestamptz not null default now()
);
create table if not exists svc_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid, audience text not null check (audience in ('customer','provider','admin')),
  booking_id uuid, type text not null, title text not null, message text, is_read boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists idx_svc_notif_user on svc_notifications (user_id, is_read, created_at desc);
create table if not exists svc_audit_log (
  id bigserial primary key, actor_id uuid, actor_role text, action text not null, entity text, entity_id text,
  data jsonb, created_at timestamptz not null default now()
);

-- ───────────── atomic money operations ─────────────
-- Customer confirmed (or auto-confirmed): COMPLETED -> SETTLEMENT_PENDING and commission held -> earned, in one transaction.
create or replace function svc_settle(p_booking uuid) returns boolean language plpgsql as $$
declare n int;
begin
  update svc_bookings set status = 'SETTLEMENT_PENDING', customer_confirmed_at = now(), updated_at = now()
   where id = p_booking and status = 'COMPLETED';
  get diagnostics n = row_count;
  if n = 0 then return false; end if;
  update svc_commissions set status = 'earned', earned_at = now() where booking_id = p_booking and status = 'held';
  insert into svc_status_history (booking_id, from_status, to_status, actor_type, note) values (p_booking, 'COMPLETED', 'SETTLEMENT_PENDING', 'system', 'Completion confirmed');
  update svc_providers set jobs_completed = jobs_completed + 1
   where id = (select provider_id from svc_bookings where id = p_booking);
  return true;
end $$;

-- Provider withdrawal: locks the provider, sums unpaid earned commissions, creates the payout and stamps them. One transaction.
create or replace function svc_request_payout(p_provider uuid, p_reference text, p_min numeric) returns uuid language plpgsql as $$
declare total numeric; pid uuid; prov record;
begin
  select * into prov from svc_providers where id = p_provider for update;
  if prov.id is null or prov.status <> 'verified' then raise exception 'provider not verified'; end if;
  if prov.account_number is null or prov.bank_code is null then raise exception 'bank details missing'; end if;
  select coalesce(sum(provider_amount), 0) into total from svc_commissions where provider_id = p_provider and status = 'earned' and payout_id is null
     and booking_id in (select id from svc_bookings where status <> 'DISPUTED');
  if total <= 0 or total < p_min then raise exception 'balance below minimum'; end if;
  insert into svc_payouts (provider_id, amount, reference, bank_name, bank_code, account_number, account_name)
    values (p_provider, total, p_reference, prov.bank_name, prov.bank_code, prov.account_number, prov.account_name) returning id into pid;
  update svc_commissions set payout_id = pid where provider_id = p_provider and status = 'earned' and payout_id is null
     and booking_id in (select id from svc_bookings where status <> 'DISPUTED');
  return pid;
end $$;

-- Payout outcome (idempotent: only acts while the payout is requested/processing).
create or replace function svc_finish_payout(p_payout uuid, p_ok boolean, p_note text, p_admin uuid) returns boolean language plpgsql as $$
declare n int;
begin
  if p_ok then
    update svc_payouts set status = 'paid', processed_at = now(), processed_by = p_admin, note = coalesce(p_note, note)
     where id = p_payout and status in ('requested','processing');
    get diagnostics n = row_count;
    if n = 0 then return false; end if;
    update svc_commissions set status = 'paid_out' where payout_id = p_payout and status = 'earned';
    update svc_bookings set status = 'SETTLED', updated_at = now()
     where id in (select booking_id from svc_commissions where payout_id = p_payout) and status = 'SETTLEMENT_PENDING';
  else
    update svc_payouts set status = 'failed', processed_at = now(), processed_by = p_admin, note = coalesce(p_note, note)
     where id = p_payout and status in ('requested','processing');
    get diagnostics n = row_count;
    if n = 0 then return false; end if;
    update svc_commissions set payout_id = null where payout_id = p_payout and status = 'earned';
  end if;
  return true;
end $$;

-- ───────────── lock the tables down (backend uses the service role, which bypasses RLS) ─────────────
do $$ declare t text; begin
  foreach t in array array['svc_categories','svc_subcategories','svc_vehicle_types','svc_providers','svc_provider_services','svc_provider_vehicles',
    'svc_provider_areas','svc_provider_availability','svc_provider_documents','svc_bookings','svc_booking_offers','svc_booking_quotes','svc_status_history',
    'svc_messages','svc_payments','svc_refunds','svc_payouts','svc_commissions','svc_reviews','svc_disputes','svc_notifications','svc_audit_log'] loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

-- ───────────── seed data ─────────────
insert into svc_categories (id, name, description, sort) values
  ('moving','Moving & Relocation','Trucks and professional movers',1),
  ('cleaning','Cleaning Services','Home, office and post-construction cleaning',2),
  ('fumigation','Fumigation Services','Pest control by qualified providers',3)
on conflict (id) do nothing;

insert into svc_subcategories (code, category_id, name, sort) values
  ('moving_standard','moving','Moving & relocation',1),
  ('clean_regular','cleaning','Regular home cleaning',1),('clean_deep','cleaning','Deep cleaning',2),
  ('clean_move_in','cleaning','Move-in cleaning',3),('clean_move_out','cleaning','Move-out cleaning',4),
  ('clean_office','cleaning','Office cleaning',5),('clean_commercial','cleaning','Commercial property cleaning',6),
  ('clean_post_construction','cleaning','Post-construction cleaning',7),('clean_upholstery','cleaning','Upholstery cleaning',8),
  ('clean_carpet','cleaning','Carpet cleaning',9),('clean_kitchen_bath','cleaning','Kitchen and bathroom cleaning',10),
  ('fum_general','fumigation','General household fumigation',1),('fum_cockroach','fumigation','Cockroach treatment',2),
  ('fum_rodent','fumigation','Rodent control',3),('fum_termite','fumigation','Termite treatment',4),
  ('fum_bedbug','fumigation','Bedbug treatment',5),('fum_mosquito','fumigation','Mosquito control',6),
  ('fum_commercial','fumigation','Office and commercial fumigation',7),('fum_post_construction','fumigation','Post-construction pest treatment',8)
on conflict (code) do nothing;

insert into svc_vehicle_types (code, name, rank, capacity_kg, capacity_m3, max_bedrooms) values
  ('small_van','Small van',1,500,3.0,1),('pickup','Pickup truck',2,1000,4.0,1),
  ('small_truck','Small moving truck',3,2000,12.0,2),('medium_truck','Medium moving truck',4,5000,25.0,3),
  ('large_truck','Large moving truck',5,10000,40.0,5),('heavy_truck','Heavy-duty commercial truck',6,20000,60.0,99)
on conflict (code) do nothing;

insert into app_settings (setting_key, setting_value) values
  ('svc_enabled','true'),
  ('svc_commission_pct','20'),
  ('svc_radius_steps_km','5,10,20'),
  ('svc_accept_window_minutes','10'),
  ('svc_quote_window_hours','24'),
  ('svc_auto_confirm_hours','48'),
  ('svc_min_payout','5000'),
  ('svc_pilot_cities','Abuja')
on conflict (setting_key) do nothing;
insert into app_settings (setting_key, setting_json) values
  ('svc_cancel_policy','{"free_before_hours":24,"late_fee_pct":10,"en_route_fee_pct":50}'::jsonb),
  ('svc_price_rules','{"moving":{"base":15000,"per_km":350,"min_per_km":150,"max_per_km":1200,"vehicle_multiplier":{"small_van":1,"pickup":1.2,"small_truck":1.8,"medium_truck":2.6,"large_truck":3.6,"heavy_truck":5},"load_unload":8000,"extra_worker":4000,"packing":10000,"estimate_spread_pct":20},"cleaning":{"base":12000,"per_room":4000,"min_per_room":1500,"max_per_room":15000,"frequency_discount_pct":10,"estimate_spread_pct":25},"fumigation":{"base":15000,"per_room":3500,"min_per_room":1500,"max_per_room":12000,"severity_multiplier":{"low":1,"medium":1.3,"high":1.7},"estimate_spread_pct":25}}'::jsonb)
on conflict (setting_key) do nothing;
