// "I sent my e-Transfer": the routes must refuse anyone not logged in.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.SENTRY_DSN = '';

jest.mock('stripe', () => jest.fn(() => ({ checkout: { sessions: { create: jest.fn() } }, webhooks: { constructEvent: jest.fn() }, invoices: { list: jest.fn() } })));
jest.mock('@supabase/supabase-js', () => {
  const builder = {};
  ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'is', 'not', 'order', 'limit', 'update', 'insert'].forEach((m) => { builder[m] = jest.fn(() => builder); });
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

describe('payment declarations require a login', () => {
  test.each([
    ['post', '/api/tenant-portal/declare-payment'],
    ['get', '/api/declarations'],
    ['post', '/api/declarations/abc/confirm'],
    ['post', '/api/declarations/abc/reject'],
  ])('%s %s', async (method, url) => {
    const res = await request(app)[method](url).send({ amount: 130000 });
    expect([401, 403]).toContain(res.status);
  });
});
