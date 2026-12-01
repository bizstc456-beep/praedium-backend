-- Referral program: every customer gets a shareable code from signup;
-- referring someone who goes on to pay for their first month credits the
-- referrer one free month.
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS referral_code text UNIQUE,
  ADD COLUMN IF NOT EXISTS referred_by text REFERENCES customers(referral_code),
  ADD COLUMN IF NOT EXISTS referral_reward_given boolean NOT NULL DEFAULT false;

-- Backfill a code for every existing customer who doesn't have one yet,
-- so referrals work immediately for accounts created before this migration.
UPDATE customers
SET referral_code = upper(substr(md5(random()::text || user_id::text), 1, 8))
WHERE referral_code IS NULL;
