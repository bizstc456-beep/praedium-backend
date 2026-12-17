-- Founding-landlord offer: marks the landlords who got the founding discount.
alter table public.customers add column if not exists founding_member boolean not null default false;
alter table public.customers add column if not exists founding_since timestamptz;
