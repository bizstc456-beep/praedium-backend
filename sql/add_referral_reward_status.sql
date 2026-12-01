-- Referral program, round 2: record what happened to each referral reward,
-- not just whether one was paid. referral_reward_given stays true only when
-- a free month was actually credited (that's what Settings counts), and
-- referral_reward_status says why when it wasn't:
--   credited                 one free month added to the referrer's balance
--   capped                   referrer already earned the maximum (12) free months
--   blocked_same_card        both accounts paid with the same card
--   skipped_no_subscription  referrer had no active subscription to credit
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS referral_reward_status text;

UPDATE customers
SET referral_reward_status = 'credited'
WHERE referral_reward_given = true AND referral_reward_status IS NULL;
