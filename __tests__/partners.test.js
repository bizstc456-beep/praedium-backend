const { createPartners, normalizeCode, codeFromName } = require('../lib/partners');

// Tiny in-memory stand-in for the Supabase query builder.
function fakeDb(tables) {
  function query(name) {
    const rows = tables[name] = tables[name] || [];
    let filters = []; let op = 'select'; let patch = null; let inserted = null; let order = null;
    const match = (r) => filters.every((f) => f(r));
    const q = {
      select() { return q; },
      eq(k, v) { filters.push((r) => r[k] === v); return q; },
      is(k, v) { filters.push((r) => (r[k] == null ? null : r[k]) === v); return q; },
      not(k, _op, v) { filters.push((r) => (r[k] == null ? null : r[k]) !== v); return q; },
      order(k, o) { order = { k, asc: !o || o.ascending !== false }; return q; },
      update(p) { op = 'update'; patch = p; return q; },
      insert(arr) { op = 'insert'; inserted = arr.map((r) => ({ id: `id${rows.length + 1}`, created_at: new Date().toISOString(), ...r })); return q; },
      run() {
        if (op === 'insert') { rows.push(...inserted); return { data: inserted, error: null }; }
        let hit = rows.filter(match);
        if (op === 'update') { hit.forEach((r) => Object.assign(r, patch)); return { data: hit, error: null }; }
        if (order) hit = [...hit].sort((a, b) => (a[order.k] > b[order.k] ? 1 : -1) * (order.asc ? 1 : -1));
        return { data: hit, error: null };
      },
      maybeSingle: async () => { const r = q.run(); return { data: r.data[0] || null, error: null }; },
      single: async () => { const r = q.run(); return r.data[0] ? { data: r.data[0], error: null } : { data: null, error: { message: 'none' } }; },
      then(res) { res(q.run()); },
    };
    return q;
  }
  return { from: query, tables };
}

describe('affiliate partners', () => {
  test('codes are cleaned and derived from names', () => {
    expect(normalizeCode(' mrex-24 !')).toBe('MREX-24');
    expect(codeFromName('Collège MREX')).toBe('COLLEGEMRE');
  });

  test('create, attach on signup, earn once on the first paid invoice, mark paid', async () => {
    const db = fakeDb({ customers: [{ user_id: 'u1', stripe_customer_id: 'cus_1', subscription_status: 'trialing' }] });
    const p = createPartners({ supabase: db });
    const partner = await p.create({ name: 'Le Radar Multilogement', email: 'a@b.co' });
    expect(partner.code).toBe('LERADARMUL');
    expect(partner.stats_token.length).toBeGreaterThan(16);
    expect(partner.bounty_cents).toBe(5000);

    expect(await p.attachToNewAccount('u1', 'nope')).toBeNull();
    expect(await p.attachToNewAccount('u1', 'leradarmul')).toBe('LERADARMUL');
    expect(await p.codeForUser('u1')).toBe('LERADARMUL');

    await p.afterInvoicePaid({ customer: 'cus_1', amount_paid: 0 }); // trial invoice
    expect(db.tables.customers[0].partner_bounty_status).toBeUndefined();
    await p.afterInvoicePaid({ customer: 'cus_1', amount_paid: 3900 });
    expect(db.tables.customers[0].partner_bounty_status).toBe('earned');
    const firstEarned = db.tables.customers[0].partner_bounty_earned_at;
    await p.afterInvoicePaid({ customer: 'cus_1', amount_paid: 3900 }); // second month: nothing new
    expect(db.tables.customers[0].partner_bounty_earned_at).toBe(firstEarned);

    const [row] = await p.listForAdmin();
    expect(row).toMatchObject({ signups: 1, paying: 1, earned_cents: 5000, owed_cents: 5000, paid_cents: 0 });

    const stats = await p.statsForToken(partner.stats_token);
    expect(stats.referrals[0]).toMatchObject({ status: 'earned', bounty_cents: 5000 });
    expect(JSON.stringify(stats)).not.toMatch(/u1|cus_1/); // nothing that identifies the landlord

    expect(await p.markPaid(partner.id)).toEqual({ count: 1, cents: 5000 });
    expect((await p.statsForToken(partner.stats_token)).paid_cents).toBe(5000);
  });

  test('inactive partners and bad tokens are ignored', async () => {
    const db = fakeDb({ customers: [{ user_id: 'u2' }] });
    const p = createPartners({ supabase: db });
    const partner = await p.create({ name: 'APQ', code: 'APQ' });
    await p.setActive(partner.id, false);
    expect(await p.attachToNewAccount('u2', 'APQ')).toBeNull();
    expect(await p.statsForToken('short')).toBeNull();
    await expect(p.create({ name: 'Other', code: 'APQ' })).rejects.toThrow('already used');
  });
});
