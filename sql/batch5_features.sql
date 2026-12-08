-- ============================================================
-- Praedium: batch 5 features
-- Listings and rental applications, inspections, mileage log,
-- owner portal, team members, API keys.
-- ============================================================
-- Run once in Supabase Dashboard -> SQL Editor -> New query.
-- Safe to re-run: every statement checks before creating.
--
-- The server talks to these tables with the service-role key, so RLS is
-- turned on with no policies: nobody can read them with the public anon key.

-- ---------- Vacancy listings ----------
create table if not exists public.listings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  property_id uuid not null references public.properties(id) on delete cascade,
  unit_label text,
  title text,
  description text,
  rent integer,                       -- cents per month
  available_date date,
  rooms text,                         -- Quebec style: "4 1/2"
  bedrooms integer,
  bathrooms numeric(3,1),
  size_sqft integer,
  included text[] not null default '{}',
  pets text not null default 'discuss',
  smoking_allowed boolean not null default false,
  lease_term text,
  show_street boolean not null default false,
  contact_phone text,
  photos jsonb not null default '[]'::jsonb,
  status text not null default 'draft' check (status in ('draft', 'published', 'closed')),
  slug text not null unique,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
create index if not exists listings_user_idx on public.listings (user_id);
alter table public.listings enable row level security;

create table if not exists public.applications (
  id uuid primary key default gen_random_uuid(),
  listing_id uuid not null references public.listings(id) on delete cascade,
  user_id uuid not null,
  status text not null default 'new' check (status in ('new', 'shortlisted', 'declined', 'approved')),
  full_name text not null,
  email text not null,
  phone text,
  lang text,
  details jsonb not null default '{}'::jsonb,
  landlord_notes text,
  consent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists applications_listing_idx on public.applications (listing_id);
create index if not exists applications_user_idx on public.applications (user_id);
alter table public.applications enable row level security;

-- ---------- Move-in / move-out inspections ----------
create table if not exists public.inspections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  property_id uuid not null references public.properties(id) on delete cascade,
  tenant_id uuid references public.tenants(id) on delete set null,
  type text not null check (type in ('move_in', 'move_out')),
  inspection_date date not null,
  unit_label text,
  tenant_name text,
  rooms jsonb not null default '[]'::jsonb,
  keys_given text,
  meter_readings text,
  general_notes text,
  compare_to uuid references public.inspections(id) on delete set null,
  status text not null default 'draft' check (status in ('draft', 'awaiting_tenant', 'awaiting_landlord', 'signed')),
  landlord_signature text,
  landlord_signed_at timestamptz,
  tenant_signature text,
  tenant_signed_at timestamptz,
  tenant_comments text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz
);
create index if not exists inspections_user_idx on public.inspections (user_id);
create index if not exists inspections_tenant_idx on public.inspections (tenant_id);
alter table public.inspections enable row level security;

-- ---------- Mileage log ----------
create table if not exists public.mileage_trips (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  trip_date date not null,
  property_id uuid references public.properties(id) on delete set null,
  purpose text not null default 'other',
  km numeric(7,1) not null,
  round_trip boolean not null default false,
  from_place text,
  to_place text,
  notes text,
  created_at timestamptz not null default now()
);
create index if not exists mileage_trips_user_date_idx on public.mileage_trips (user_id, trip_date);
alter table public.mileage_trips enable row level security;

create table if not exists public.mileage_years (
  user_id uuid not null,
  year integer not null,
  total_km integer,
  odometer_start integer,
  odometer_end integer,
  updated_at timestamptz,
  primary key (user_id, year)
);
alter table public.mileage_years enable row level security;

-- ---------- Owner portal ----------
create table if not exists public.owners (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  company text,
  email text,
  phone text,
  preferred_language text not null default 'fr',
  management_fee_pct numeric(5,2) not null default 0,
  notes text,
  share_token text unique,
  last_statement_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists owners_user_idx on public.owners (user_id);
alter table public.owners enable row level security;

alter table public.properties add column if not exists owner_id uuid references public.owners(id) on delete set null;

create table if not exists public.owner_payouts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references public.owners(id) on delete cascade,
  user_id uuid not null,
  payout_date date not null,
  amount integer not null,            -- cents
  method text,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists owner_payouts_owner_idx on public.owner_payouts (owner_id, payout_date);
alter table public.owner_payouts enable row level security;

-- ---------- Team members ----------
create table if not exists public.team_members (
  id uuid primary key default gen_random_uuid(),
  owner_user_id uuid not null,
  member_user_id uuid,
  email text not null,
  name text,
  role text not null default 'manager' check (role in ('manager', 'viewer')),
  status text not null default 'invited' check (status in ('invited', 'active', 'revoked')),
  invite_token text unique,
  preferred_language text,
  invited_at timestamptz not null default now(),
  accepted_at timestamptz
);
create index if not exists team_members_owner_idx on public.team_members (owner_user_id);
create index if not exists team_members_member_idx on public.team_members (member_user_id) where status = 'active';
alter table public.team_members enable row level security;

-- ---------- Personal API keys ----------
create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  prefix text not null,
  key_hash text not null unique,      -- SHA-256 of the key; the key itself is never stored
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index if not exists api_keys_user_idx on public.api_keys (user_id);
alter table public.api_keys enable row level security;
