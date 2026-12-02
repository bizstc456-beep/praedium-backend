-- Rent due day: the day of the month a tenant's rent is due (1-31).
-- Filled in from the lease start by default, but editable, since many
-- Quebec tenants who move in mid-month pay a partial first month and then
-- pay on the 1st. Days 29-31 fall back to the last day of shorter months.
ALTER TABLE tenants
  ADD COLUMN IF NOT EXISTS rent_due_day smallint
  CHECK (rent_due_day BETWEEN 1 AND 31);

-- Existing tenants keep today's behaviour: due on their lease start day.
UPDATE tenants
SET rent_due_day = EXTRACT(DAY FROM lease_start_date)::smallint
WHERE rent_due_day IS NULL AND lease_start_date IS NOT NULL;
