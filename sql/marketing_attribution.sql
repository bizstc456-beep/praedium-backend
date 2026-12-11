-- Praedium: where each signup came from.
-- "How did you hear about us?" answer, an optional detail (which podcast,
-- which accountant...), and the first-touch campaign data (UTM tags, ad
-- click ids, referrer, landing page). Safe to run more than once.
alter table public.customers add column if not exists heard_about text;
alter table public.customers add column if not exists heard_about_detail text;
alter table public.customers add column if not exists attribution jsonb;
