// The Resend inbound webhook must reject anything not signed by Resend:
// otherwise anyone could post a fake "you received $1,300" email.
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_secret';
process.env.SENTRY_DSN = '';
const SECRET_BYTES = Buffer.from('praedium-test-secret-0123456789');
process.env.RESEND_INBOUND_WEBHOOK_SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;

jest.mock('stripe', () => jest.fn(() => ({ checkout: { sessions: { create: jest.fn() } }, webhooks: { constructEvent: jest.fn() }, invoices: { list: jest.fn() } })));
jest.mock('@supabase/supabase-js', () => {
  const builder = {};
  ['select', 'eq', 'in', 'gte', 'lte', 'lt', 'is', 'not', 'order', 'limit', 'update', 'insert'].forEach((m) => { builder[m] = jest.fn(() => builder); });
  builder.single = jest.fn(() => Promise.resolve({ data: null, error: null }));
  builder.then = (resolve) => resolve({ data: [], error: null });
  const client = { auth: { getUser: jest.fn() }, from: jest.fn(() => builder), storage: { from: jest.fn() } };
  return { createClient: jest.fn(() => client) };
});
jest.mock('twilio', () => { const f = jest.fn(() => ({ messages: { create: jest.fn() } })); f.validateRequest = jest.fn(() => true); return f; });

const crypto = require('crypto');
const request = require('supertest');
const app = require('../server');

const sign = (id, ts, body) => `v1,${crypto.createHmac('sha256', SECRET_BYTES).update(`${id}.${ts}.${body}`).digest('base64')}`;

describe('Resend inbound webhook', () => {
  const body = JSON.stringify({ type: 'email.received', data: { email_id: 'e1', to: ['nobody@example.com'] } });

  test('rejects a request with no signature', async () => {
    const res = await request(app).post('/api/webhooks/resend-inbound').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(400);
  });

  test('rejects a wrong signature', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await request(app).post('/api/webhooks/resend-inbound')
      .set('Content-Type', 'application/json')
      .set('svix-id', 'msg_1').set('svix-timestamp', ts).set('svix-signature', 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')
      .send(body);
    expect(res.status).toBe(400);
  });

  test('rejects an old timestamp (replay)', async () => {
    const ts = String(Math.floor(Date.now() / 1000) - 3600);
    const res = await request(app).post('/api/webhooks/resend-inbound')
      .set('Content-Type', 'application/json')
      .set('svix-id', 'msg_1').set('svix-timestamp', ts).set('svix-signature', sign('msg_1', ts, body))
      .send(body);
    expect(res.status).toBe(400);
  });

  test('accepts a correctly signed request', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const res = await request(app).post('/api/webhooks/resend-inbound')
      .set('Content-Type', 'application/json')
      .set('svix-id', 'msg_1').set('svix-timestamp', ts).set('svix-signature', sign('msg_1', ts, body))
      .send(body);
    expect(res.status).toBe(200);
  });

  test('finds the landlord token among the recipients', () => {
    const { inboundTokenFrom } = app.__test;
    expect(inboundTokenFrom(['felix@gmail.com', 'PDabc123@in.praedium.pro'])).toBe('pdabc123');
    expect(inboundTokenFrom(['Felix <pdxyz+rent@in.praedium.pro>'])).toBe('pdxyz');
    expect(inboundTokenFrom(['someone@praedium.pro'])).toBeNull();
  });
});
