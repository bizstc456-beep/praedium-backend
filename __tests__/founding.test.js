const { createFounding, FOUNDING_COUPON_ID } = require('../lib/founding');

function fakeSupabase({ taken = 0, customer = null, countError = null } = {}) {
  const updates = [];
  return {
    updates,
    from() {
      const q = {
        _head: false,
        select(cols, opts) { this._head = !!(opts && opts.head); return this; },
        eq() { return this; },
        update(v) { updates.push(v); return { eq: async () => ({ error: null }) }; },
        maybeSingle: async () => ({ data: customer, error: null }),
        then(resolve) { resolve(countError ? { error: countError } : { count: taken, error: null }); },
      };
      return q;
    },
  };
}

function fakeStripe({ couponExists = true, sub = {}, paid = [] } = {}) {
  const calls = { created: 0, deleted: 0 };
  return {
    calls,
    coupons: {
      retrieve: async () => { if (!couponExists) { const e = new Error('nope'); e.statusCode = 404; throw e; } return {}; },
      create: async () => { calls.created++; return {}; },
    },
    subscriptions: {
      retrieve: async () => ({ id: 'sub_1', ...sub }),
      deleteDiscount: async () => { calls.deleted++; },
      update: async () => {},
    },
    invoices: { list: async () => ({ data: paid }) },
  };
}

describe('founding offer', () => {
  afterEach(() => { delete process.env.FOUNDING_LIMIT; delete process.env.FOUNDING_OFFER; });

  test('counts spots left', async () => {
    const f = createFounding({ supabase: fakeSupabase({ taken: 7 }), stripe: fakeStripe() });
    expect(await f.getSpots()).toEqual({ active: true, limit: 25, taken: 7, remaining: 18 });
  });

  test('closes at the limit and can be switched off', async () => {
    let f = createFounding({ supabase: fakeSupabase({ taken: 25 }), stripe: fakeStripe() });
    expect((await f.getSpots()).active).toBe(false);
    process.env.FOUNDING_OFFER = 'off';
    f = createFounding({ supabase: fakeSupabase({ taken: 0 }), stripe: fakeStripe() });
    expect((await f.getSpots()).active).toBe(false);
  });

  test('stays off when the column is missing', async () => {
    const f = createFounding({ supabase: fakeSupabase({ countError: { message: 'column does not exist' } }), stripe: fakeStripe() });
    expect((await f.getSpots()).active).toBe(false);
  });

  test('first checkout gets the coupon, created if missing', async () => {
    const stripe = fakeStripe({ couponExists: false });
    const f = createFounding({ supabase: fakeSupabase({ customer: { stripe_subscription_id: null, founding_member: false } }), stripe });
    expect(await f.checkoutDiscountFor('u1')).toEqual([{ coupon: FOUNDING_COUPON_ID }]);
    expect(stripe.calls.created).toBe(1);
  });

  test('a returning subscriber does not get it again', async () => {
    const f1 = createFounding({ supabase: fakeSupabase({ customer: { stripe_subscription_id: 'sub_old', founding_member: false } }), stripe: fakeStripe() });
    expect(await f1.checkoutDiscountFor('u1')).toBeNull();
    const f2 = createFounding({ supabase: fakeSupabase({ customer: { stripe_subscription_id: null, founding_member: true } }), stripe: fakeStripe() });
    expect(await f2.checkoutDiscountFor('u1')).toBeNull();
  });

  test('partner landlords get the deal even when the public spots are gone', async () => {
    process.env.FOUNDING_OFFER = 'off';
    const f = createFounding({ supabase: fakeSupabase({ taken: 25, customer: { stripe_subscription_id: null } }), stripe: fakeStripe() });
    expect(await f.checkoutDiscountFor('u1')).toBeNull();
    expect(await f.partnerDiscountFor('u1')).toEqual([{ coupon: FOUNDING_COUPON_ID }]);
    const g = createFounding({ supabase: fakeSupabase({ customer: { stripe_subscription_id: 'sub_old' } }), stripe: fakeStripe() });
    expect(await g.partnerDiscountFor('u1')).toBeNull();
  });

  test('removes the coupon after the 3rd paid month only', async () => {
    const sub = { discount: { coupon: { id: FOUNDING_COUPON_ID } } };
    const two = fakeStripe({ sub, paid: [{ amount_paid: 0 }, { amount_paid: 1950 }, { amount_paid: 1950 }] });
    await createFounding({ supabase: fakeSupabase(), stripe: two }).afterInvoicePaid({ subscription: 'sub_1', amount_paid: 1950 });
    expect(two.calls.deleted).toBe(0);
    const three = fakeStripe({ sub, paid: [{ amount_paid: 0 }, { amount_paid: 1950 }, { amount_paid: 1950 }, { amount_paid: 1950 }] });
    await createFounding({ supabase: fakeSupabase(), stripe: three }).afterInvoicePaid({ parent: { subscription_details: { subscription: 'sub_1' } }, amount_paid: 1950 });
    expect(three.calls.deleted).toBe(1);
  });

  test('ignores subscriptions without the founding coupon', async () => {
    const s = fakeStripe({ sub: {}, paid: [{ amount_paid: 1 }, { amount_paid: 1 }, { amount_paid: 1 }] });
    await createFounding({ supabase: fakeSupabase(), stripe: s }).afterInvoicePaid({ subscription: 'sub_1', amount_paid: 3900 });
    expect(s.calls.deleted).toBe(0);
  });
});
