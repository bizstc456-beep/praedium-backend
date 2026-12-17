-- Affiliate partners: one row per partner, plus the partner and bounty on
-- each landlord they bring in. Only the server (service role) reads the
-- partners table; row-level security with no policies blocks everyone else.
create table if not exists public.partners (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text,
  code text not null unique,
  stats_token text not null unique,
  bounty_cents integer not null default 5000,
  active boolean not null default true,
  notes text,
  created_at timestamptz not null default now()
);
alter table public.partners enable row level security;

alter table public.customers add column if not exists partner_code text;
alter table public.customers add column if not exists partner_bounty_status text;
alter table public.customers add column if not exists partner_bounty_cents integer;
alter table public.customers add column if not exists partner_bounty_earned_at timestamptz;
alter table public.customers add column if not exists partner_bounty_paid_at timestamptz;
create index if not exists customers_partner_code_idx on public.customers (partner_code);
