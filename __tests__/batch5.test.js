// Batch 5: listings, inspections, mileage, assistant, owner portal, team,
// accounting export and API keys.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.SENTRY_DSN = '';

jest.mock('stripe', () => jest.fn(() => ({ checkout: { sessions: { create: jest.fn() } }, webhooks: { constructEvent: jest.fn() }, invoices: { list: jest.fn() } })));
jest.mock('@supabase/supabase-js', () => {
  const builder = {};
  ['select', 'eq', 'neq', 'in', 'gte', 'lte', 'lt', 'is', 'not', 'order', 'limit', 'update', 'insert', 'delete', 'upsert'].forEach((m) => { builder[m] = jest.fn(() => builder); });
  builder.single = jest.fn(() => Promise.resolve({ data: null, error: null }));
  builder.then = (resolve) => resolve({ data: [], error: null });
  const client = {
    auth: { getUser: jest.fn(() => Promise.resolve({ data: { user: null }, error: { message: 'invalid' } })) },
    from: jest.fn(() => builder),
    storage: { from: jest.fn() },
  };
  return { createClient: jest.fn(() => client) };
});
jest.mock('twilio', () => { const f = jest.fn(() => ({ messages: { create: jest.fn() } })); f.validateRequest = jest.fn(() => true); return f; });

const request = require('supertest');
const app = require('../server');
const { buildInspectionPdf, cleanRooms, compareMap } = require('../lib/inspectionPdf');
const { computeStatement, monthRange, buildOwnerStatementPdf } = require('../lib/ownerStatement');
const { yearSummary } = require('../features/mileage');
const { ledger, exportCsv } = require('../features/accounting');
const { createTeamAccess } = require('../features/team');

describe('new landlord routes require a login', () => {
  test.each([
    ['get', '/api/listings'], ['post', '/api/listings'], ['put', '/api/listings/x'], ['delete', '/api/listings/x'],
    ['get', '/api/applications'], ['put', '/api/applications/x'],
    ['get', '/api/inspections'], ['post', '/api/inspections'], ['get', '/api/inspections/x/pdf'], ['post', '/api/inspections/x/sign'],
    ['get', '/api/mileage'], ['post', '/api/mileage'], ['get', '/api/mileage/export.csv'],
    ['post', '/api/assistant'],
    ['get', '/api/owners'], ['post', '/api/owners'], ['get', '/api/owners/x/statement'],
    ['get', '/api/team'], ['post', '/api/team/invite'], ['post', '/api/team/accept'],
    ['get', '/api/accounting/export'], ['get', '/api/api-keys'], ['post', '/api/api-keys'],
    ['get', '/api/tenant-portal/inspections'],
  ])('%s %s', async (method, url) => {
    const res = await request(app)[method](url).send({});
    expect(res.status).toBe(401);
  });
});

describe('public routes', () => {
  test('unknown listing is a 404', async () => {
    const res = await request(app).get('/api/public/listings/nope');
    expect(res.status).toBe(404);
  });
  test('applying to an unknown listing is a 404', async () => {
    const res = await request(app).post('/api/public/listings/nope/apply').send({ full_name: 'A', email: 'a@b.co', phone: '5145551234', consent: true });
    expect(res.status).toBe(404);
  });
  test('owner portal with a bad token is a 404', async () => {
    const res = await request(app).get('/api/public/owner/short');
    expect(res.status).toBe(404);
  });
  test('the API refuses requests without a key', async () => {
    const res = await request(app).get('/api/v1/properties');
    expect(res.status).toBe(401);
  });
  test('the API refuses an unknown key', async () => {
    const res = await request(app).get('/api/v1/payments').set('Authorization', 'Bearer pdm_notarealkey');
    expect(res.status).toBe(401);
  });
});

describe('inspection report', () => {
  const rooms = cleanRooms([{ name: 'Cuisine', items: [{ label: 'Murs', condition: 'good' }, { label: 'Comptoir', condition: 'damaged', notes: 'Brûlure' }, { label: 'X', condition: 'weird' }] }]);
  test('cleans unknown conditions', () => {
    expect(rooms[0].items[2].condition).toBe('');
    expect(rooms[0].items[0].id).toBeTruthy();
  });
  test('compares by room and item', () => {
    expect(compareMap(rooms)).toEqual({ 'Cuisine|Murs': 'good', 'Cuisine|Comptoir': 'damaged' });
  });
  test('builds a PDF in both languages', async () => {
    for (const lang of ['fr', 'en']) {
      const buf = await buildInspectionPdf({ lang, type: 'move_out', rooms, compare: { 'Cuisine|Murs': 'good' }, property: '1 rue A', tenantName: 'Ann' });
      expect(buf.slice(0, 4).toString()).toBe('%PDF');
    }
  });
});

describe('owner statement', () => {
  const data = {
    properties: [{ id: 'p1', address: '1 rue A', city: 'Laval' }, { id: 'p2', address: '2 rue B' }],
    tenants: [{ id: 't1', property_id: 'p1', name: 'Ann' }, { id: 't2', property_id: 'p2', name: 'Bob' }],
    payments: [
      { tenant_id: 't1', amount: 120000, payment_date: '2026-11-01', status: 'paid' },
      { tenant_id: 't2', amount: 90000, payment_date: '2026-11-03' },
      { tenant_id: 't1', amount: 120000, payment_date: '2026-10-01', status: 'paid' },
      { tenant_id: 't2', amount: 5000, payment_date: '2026-11-05', status: 'pending' },
    ],
    expenses: [{ property_id: 'p1', amount: 30000, expense_date: '2026-11-12', category: 'repairs' }],
    payouts: [{ payout_date: '2026-11-20', amount: 100000 }],
  };
  test('month range handles month lengths', () => {
    expect(monthRange('2026-02')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(monthRange('2026-13')).toBeNull();
  });
  test('totals, fee and balance', () => {
    const st = computeStatement(data, monthRange('2026-11'), 10);
    expect(st.totals).toEqual({ rent: 210000, expenses: 30000, fee: 21000, net: 159000 });
    expect(st.balance).toBe(59000);
    expect(st.properties[1].payments).toHaveLength(1);
  });
  test('builds a PDF', async () => {
    const st = computeStatement(data, monthRange('2026-11'), 8);
    const buf = await buildOwnerStatementPdf(st, { lang: 'fr', ownerName: 'O', periodLabel: 'novembre 2026', formatMoney: (c) => `${c / 100} $`, formatDate: (d) => d });
    expect(buf.slice(0, 4).toString()).toBe('%PDF');
  });
});

describe('mileage', () => {
  test('round trips count twice and the percentage uses total km', () => {
    const s = yearSummary([{ km: 10, round_trip: true }, { km: 5.5 }], 2000);
    expect(s.rental_km).toBe(25.5);
    expect(s.business_pct).toBe(1.3);
  });
  test('no total km means no percentage', () => {
    expect(yearSummary([{ km: 10 }], null).business_pct).toBeNull();
  });
});

describe('accounting export', () => {
  const p = {
    properties: [{ id: 'p1', address: '1 rue A', city: 'Laval' }],
    tenants: [{ id: 't1', property_id: 'p1', name: 'Ann', unit_label: '2' }],
    payments: [{ id: 'pay1', tenant_id: 't1', amount: 120000, payment_date: '2026-11-01', status: 'paid' }],
    expenses: [{ id: 'exp1', property_id: 'p1', amount: 4550, expense_date: '2026-11-03', category: 'utilities', notes: 'Hydro' }],
  };
  test('QuickBooks: income positive, expenses negative', () => {
    const out = exportCsv(ledger(p), 'qbo', 'dmy');
    const lines = out.replace('﻿', '').split('\r\n');
    expect(lines[0]).toBe('Date,Description,Amount');
    expect(lines[1]).toMatch(/^01\/11\/2026,.*,1200\.00$/);
    expect(lines[2]).toMatch(/-45\.50$/);
  });
  test('ledger carries T776 lines', () => {
    const out = exportCsv(ledger(p, 'fr'), 'ledger', 'iso', 'fr');
    expect(out).toContain('8141');
    expect(out).toContain('9220');
  });
});

describe('team access', () => {
  const makeSupabase = (row) => {
    const b = {};
    ['select', 'eq'].forEach((m) => { b[m] = () => b; });
    b.limit = () => Promise.resolve({ data: row ? [row] : [] });
    return { from: () => b };
  };
  const req = (method, url, params = {}) => ({ method, originalUrl: url, params, body: {}, query: {} });
  test('a non-member passes unchanged', async () => {
    const access = createTeamAccess(makeSupabase(null));
    const r = req('GET', '/api/tenants/landlord/u1', { landlord_id: 'u1' });
    expect(await access.apply(r, { id: 'u1' })).toBeNull();
    expect(r.params.landlord_id).toBe('u1');
  });
  test('a manager acts as the owner', async () => {
    const access = createTeamAccess(makeSupabase({ id: 'm', owner_user_id: 'owner', role: 'manager' }));
    const r = req('POST', '/api/tenants/landlord/u2', { landlord_id: 'u2' });
    expect(await access.apply(r, { id: 'u2', email: 'm@x.co' })).toBeNull();
    expect(r.user.id).toBe('owner');
    expect(r.params.landlord_id).toBe('owner');
  });
  test('a viewer cannot change data but can read', async () => {
    const access = createTeamAccess(makeSupabase({ id: 'm', owner_user_id: 'owner', role: 'viewer' }));
    expect((await access.apply(req('POST', '/api/expenses'), { id: 'v' }))[0]).toBe(403);
    expect(await access.apply(req('GET', '/api/expenses/landlord/v'), { id: 'v' })).toBeNull();
    expect(await access.apply(req('POST', '/api/assistant'), { id: 'v' })).toBeNull();
  });
  test('billing and API keys stay with the owner', async () => {
    const access = createTeamAccess(makeSupabase({ id: 'm', owner_user_id: 'owner', role: 'manager' }));
    expect((await access.apply(req('POST', '/api/billing/cancel'), { id: 'x' }))[0]).toBe(403);
    expect((await access.apply(req('POST', '/api/api-keys'), { id: 'x' }))[0]).toBe(403);
  });
  test('account routes keep the real identity', async () => {
    const access = createTeamAccess(makeSupabase({ id: 'm', owner_user_id: 'owner', role: 'manager' }));
    const r = req('GET', '/api/account');
    r.user = { id: 'x' };
    expect(await access.apply(r, { id: 'x' })).toBeNull();
    expect(r.user.id).toBe('x');
    expect(r.teamMember.owner_user_id).toBe('owner');
  });
});
