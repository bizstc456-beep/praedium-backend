// Founding-landlord offer: the first FOUNDING_LIMIT landlords who subscribe
// get 50% off their first 3 PAID months, then the regular price.
//
// How it works with Stripe:
// - Checkout attaches a 50%-off coupon with duration "forever". A time-based
//   ("repeating") coupon would start counting during the free trial, so a
//   landlord with a 30- or 60-day trial would get fewer than 3 paid months
//   at half price.
// - After each paid invoice, we count the subscription's paid invoices. Once
//   3 have been paid, the coupon is removed, so the 4th month is full price.
//   The check runs on every paid invoice, so if one removal fails, the next
//   invoice fixes it.
// - Price lock needs no code: a Stripe subscription keeps its price when new
//   prices are created later.
//
// Landlords from an affiliate partner get the same deal at any time
// (partnerDiscountFor); they don't use up a public spot.
// Spots are counted from customers.founding_member (sql/founding_offer.sql).
// If that column doesn't exist yet, the offer stays off and nothing breaks.

const FOUNDING_COUPON_ID = 'praedium-founding-50';
const FOUNDING_PERCENT_OFF = 50;
const FOUNDING_PAID_MONTHS = 3;

function foundingLimit() {
  const n = parseInt(process.env.FOUNDING_LIMIT || '25', 10);
  return Number.isFinite(n) && n >= 0 ? n : 25;
}

function foundingSwitchedOff() {
  return String(process.env.FOUNDING_OFFER || '').toLowerCase() === 'off';
}

function createFounding({ supabase, stripe }) {
  let couponReady = null;
  let cache = null; // { at, value }

  async function ensureCoupon() {
    if (!couponReady) {
      couponReady = (async () => {
        try {
          await stripe.coupons.retrieve(FOUNDING_COUPON_ID);
        } catch (err) {
          if (err && (err.statusCode === 404 || err.code === 'resource_missing')) {
            await stripe.coupons.create({
              id: FOUNDING_COUPON_ID,
              percent_off: FOUNDING_PERCENT_OFF,
              duration: 'forever',
              name: 'Founding landlord: 50% off 3 months',
            });
          } else {
            throw err;
          }
        }
      })().catch((err) => {
        couponReady = null; // try again next time
        throw err;
      });
    }
    return couponReady;
  }

  // { active, limit, taken, remaining }
  async function getSpots({ fresh = false } = {}) {
    const limit = foundingLimit();
    if (foundingSwitchedOff() || limit === 0) {
      return { active: false, limit, taken: 0, remaining: 0 };
    }
    if (!fresh && cache && Date.now() - cache.at < 60 * 1000) return cache.value;
    const { count, error } = await supabase
      .from('customers')
      .select('user_id', { count: 'exact', head: true })
      .eq('founding_member', true);
    if (error) {
      console.error('Founding offer: could not count spots (did sql/founding_offer.sql run?):', error.message);
      return { active: false, limit, taken: 0, remaining: 0 };
    }
    const taken = count || 0;
    const remaining = Math.max(0, limit - taken);
    const value = { active: remaining > 0, limit, taken, remaining };
    cache = { at: Date.now(), value };
    return value;
  }

  function clearCache() {
    cache = null;
  }

  // Returns the Stripe Checkout `discounts` value for this customer, or null.
  // Only a landlord's first subscription qualifies.
  async function checkoutDiscountFor(userId) {
    try {
      const spots = await getSpots({ fresh: true });
      if (!spots.active) return null;
      const { data: c, error } = await supabase
        .from('customers')
        .select('stripe_subscription_id, founding_member')
        .eq('user_id', userId)
        .maybeSingle();
      if (error || !c || c.stripe_subscription_id || c.founding_member) return null;
      await ensureCoupon();
      return [{ coupon: FOUNDING_COUPON_ID }];
    } catch (err) {
      console.error('Founding offer: checkout check failed, continuing without it:', err.message);
      return null;
    }
  }

  // Landlords who came through an affiliate partner: the same 50% off the
  // first 3 paid months, even when the public spots are gone or the offer
  // is switched off. No price lock: they're not marked founding_member, so a
  // later price increase can move them. Only their first subscription.
  async function partnerDiscountFor(userId) {
    try {
      const { data: c, error } = await supabase
        .from('customers')
        .select('stripe_subscription_id')
        .eq('user_id', userId)
        .maybeSingle();
      if (error || !c || c.stripe_subscription_id) return null;
      await ensureCoupon();
      return [{ coupon: FOUNDING_COUPON_ID }];
    } catch (err) {
      console.error('Founding offer: partner checkout check failed, continuing without it:', err.message);
      return null;
    }
  }

  async function markMember(userId) {
    try {
      const { error } = await supabase
        .from('customers')
        .update({ founding_member: true, founding_since: new Date().toISOString() })
        .eq('user_id', userId);
      if (error) throw error;
      clearCache();
    } catch (err) {
      console.error('Founding offer: could not mark founding member', userId, err.message);
    }
  }

  function hasFoundingCoupon(sub) {
    if (!sub) return false;
    if (sub.discount && sub.discount.coupon && sub.discount.coupon.id === FOUNDING_COUPON_ID) return true;
    return (sub.discounts || []).some((d) => d && typeof d === 'object'
      && ((d.coupon && d.coupon.id === FOUNDING_COUPON_ID)
        || (d.source && d.source.coupon && (d.source.coupon === FOUNDING_COUPON_ID || d.source.coupon.id === FOUNDING_COUPON_ID))));
  }

  // Call after every paid invoice. Removes the coupon once 3 paid months are done.
  async function afterInvoicePaid(invoice) {
    try {
      const subId = invoice.subscription
        || (invoice.parent && invoice.parent.subscription_details && invoice.parent.subscription_details.subscription);
      if (!subId || !(invoice.amount_paid > 0)) return;
      const sub = await stripe.subscriptions.retrieve(typeof subId === 'string' ? subId : subId.id, { expand: ['discounts'] });
      if (!hasFoundingCoupon(sub)) return;
      const invoices = await stripe.invoices.list({ subscription: sub.id, status: 'paid', limit: 20 });
      const paidMonths = invoices.data.filter((i) => i.amount_paid > 0).length;
      if (paidMonths < FOUNDING_PAID_MONTHS) return;
      try {
        await stripe.subscriptions.deleteDiscount(sub.id);
      } catch (e) {
        await stripe.subscriptions.update(sub.id, { discounts: '' });
      }
      console.log(`Founding offer: ${FOUNDING_PAID_MONTHS} paid months done, discount removed from ${sub.id}`);
    } catch (err) {
      console.error('Founding offer: could not check or remove the discount:', err.message);
    }
  }

  return { getSpots, checkoutDiscountFor, partnerDiscountFor, markMember, afterInvoicePaid, clearCache };
}

module.exports = { createFounding, FOUNDING_COUPON_ID, FOUNDING_PAID_MONTHS, FOUNDING_PERCENT_OFF };
