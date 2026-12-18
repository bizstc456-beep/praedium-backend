// Accounting exports (QuickBooks Online, Xero, a full ledger for an
// accountant or Excel) and a personal read-only API key for people who want
// to pull their data into another tool.
const crypto = require('crypto');
const { ipKeyGenerator } = require('express-rate-limit');
const { loadPortfolio } = require('./portfolio');

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// CRA form T776 (Statement of Real Estate Rentals) lines.
const T776 = {
  repairs: '8960', insurance: '8690', taxes: '9180', mortgage: '8710', utilities: '9220', management: '8871', other: '9270',
};
const CAT = {
  en: { repairs: 'Repairs and maintenance', insurance: 'Insurance', taxes: 'Property taxes', mortgage: 'Mortgage interest', utilities: 'Utilities', management: 'Management and administration fees', other: 'Other expenses' },
  fr: { repairs: 'Entretien et réparations', insurance: 'Assurances', taxes: 'Impôts fonciers', mortgage: 'Intérêts hypothécaires', utilities: 'Services publics', management: 'Frais de gestion et d’administration', other: 'Autres dépenses' },
};

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (rows) => '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');

function fmtDate(iso, style) {
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  if (style === 'dmy') return `${d}/${m}/${y}`;
  if (style === 'mdy') return `${m}/${d}/${y}`;
  return `${y}-${m}-${d}`;
}
const amt = (cents) => (Math.round(Number(cents) || 0) / 100).toFixed(2);

// Builds one list of transactions (income + expenses), oldest first.
function ledger(p, lang = 'en') {
  const fr = lang === 'fr';
  const propAddr = Object.fromEntries(p.properties.map((x) => [x.id, [x.address, x.city].filter(Boolean).join(', ')]));
  const tenant = Object.fromEntries(p.tenants.map((t) => [t.id, t]));
  const rows = [];
  p.payments.filter((x) => !x.status || x.status === 'paid').forEach((x) => {
    const t = tenant[x.tenant_id] || {};
    rows.push({
      date: String(x.payment_date).slice(0, 10), type: 'income', amount: Number(x.amount) || 0,
      property: propAddr[t.property_id] || '', unit: t.unit_label || '', party: t.name || '',
      category: fr ? 'Loyers' : 'Rent', t776: '8141',
      description: `${fr ? 'Loyer' : 'Rent'} — ${t.name || ''}${t.unit_label ? ` (${/^(unit|logement|apt|app|suite|#)/i.test(String(t.unit_label).trim()) ? t.unit_label : `${fr ? 'logement' : 'unit'} ${t.unit_label}`})` : ''}`,
      method: x.payment_method || '', reference: `PAY-${String(x.id).slice(0, 8)}`,
    });
  });
  p.expenses.forEach((x) => {
    const cat = T776[x.category] ? x.category : 'other';
    rows.push({
      date: String(x.expense_date).slice(0, 10), type: 'expense', amount: Number(x.amount) || 0,
      property: propAddr[x.property_id] || '', unit: '', party: '',
      category: CAT[fr ? 'fr' : 'en'][cat], t776: T776[cat],
      description: x.notes ? `${CAT[fr ? 'fr' : 'en'][cat]} — ${x.notes}` : CAT[fr ? 'fr' : 'en'][cat],
      method: '', reference: `EXP-${String(x.id).slice(0, 8)}`,
    });
  });
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.type.localeCompare(b.type));
}

function exportCsv(rows, format, dateStyle, lang = 'en') {
  const fr = lang === 'fr';
  if (format === 'qbo') {
    // QuickBooks Online bank upload, 3-column layout.
    return csv([['Date', 'Description', 'Amount'], ...rows.map((r) => [
      fmtDate(r.date, dateStyle), `${r.description}${r.property ? ` · ${r.property}` : ''}`, r.type === 'expense' ? `-${amt(r.amount)}` : amt(r.amount),
    ])]);
  }
  if (format === 'xero') {
    // Xero bank statement import (precoded columns).
    return csv([['Date', 'Amount', 'Payee', 'Description', 'Reference'], ...rows.map((r) => [
      fmtDate(r.date, dateStyle), r.type === 'expense' ? `-${amt(r.amount)}` : amt(r.amount), r.party || r.property, r.description, r.reference,
    ])]);
  }
  const head = fr
    ? ['Date', 'Type', 'Immeuble', 'Logement', 'Locataire / fournisseur', 'Catégorie', 'Ligne T776', 'Description', 'Montant', 'Mode de paiement', 'Référence']
    : ['Date', 'Type', 'Property', 'Unit', 'Tenant / payee', 'Category', 'T776 line', 'Description', 'Amount', 'Payment method', 'Reference'];
  return csv([head, ...rows.map((r) => [
    fmtDate(r.date, dateStyle), r.type === 'income' ? (fr ? 'Revenu' : 'Income') : (fr ? 'Dépense' : 'Expense'),
    r.property, r.unit, r.party, r.category, r.t776, r.description,
    r.type === 'expense' ? `-${amt(r.amount)}` : amt(r.amount), r.method, r.reference,
  ])]);
}

const hashKey = (key) => crypto.createHash('sha256').update(key).digest('hex');

function register(app, ctx) {
  const { supabase, requireAuth, requireActiveBilling, rateLimit } = ctx;

  app.get('/api/accounting/export', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const year = new Date().getFullYear();
      const from = isDate(req.query.from) ? req.query.from : `${year}-01-01`;
      const to = isDate(req.query.to) ? req.query.to : `${year}-12-31`;
      const format = ['qbo', 'xero', 'ledger'].includes(req.query.format) ? req.query.format : 'ledger';
      const dateStyle = ['iso', 'dmy', 'mdy'].includes(req.query.date_style) ? req.query.date_style : 'iso';
      const lang = req.query.lang === 'fr' ? 'fr' : 'en';
      const p = await loadPortfolio(supabase, req.user.id, { from, to });
      let rows = ledger(p, lang);
      if (req.query.property_id) {
        const prop = p.properties.find((x) => String(x.id) === String(req.query.property_id));
        const addr = prop ? [prop.address, prop.city].filter(Boolean).join(', ') : '__none__';
        rows = rows.filter((r) => r.property === addr);
      }
      const name = { qbo: 'quickbooks', xero: 'xero', ledger: lang === 'fr' ? 'grand-livre' : 'ledger' }[format];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="praedium-${name}-${from}-${to}.csv"`);
      res.send(exportCsv(rows, format, dateStyle, lang));
    } catch (error) {
      console.error('Accounting export failed:', error);
      res.status(500).json({ error: 'Could not build the export.' });
    }
  });

  // ---------- Personal API keys ----------
  app.get('/api/api-keys', requireAuth, async (req, res) => {
    const { data, error } = await supabase.from('api_keys').select('id, name, prefix, created_at, last_used_at')
      .eq('user_id', req.user.id).is('revoked_at', null).order('created_at');
    if (error) return res.status(500).json({ error: 'Could not load your API keys. The database update for API keys may not be applied yet.' });
    res.json({ success: true, keys: data || [] });
  });

  app.post('/api/api-keys', requireAuth, requireActiveBilling, async (req, res) => {
    const { data: existing } = await supabase.from('api_keys').select('id').eq('user_id', req.user.id).is('revoked_at', null);
    if ((existing || []).length >= 5) return res.status(400).json({ error: 'Up to 5 active keys. Revoke one first.' });
    const key = `pdm_${crypto.randomBytes(24).toString('base64url')}`;
    const row = { user_id: req.user.id, name: String((req.body && req.body.name) || '').trim().slice(0, 60) || 'API key', prefix: key.slice(0, 10), key_hash: hashKey(key) };
    const { data, error } = await supabase.from('api_keys').insert([row]).select('id, name, prefix, created_at, last_used_at').single();
    if (error) return res.status(500).json({ error: 'Could not create the key. The database update for API keys may not be applied yet.' });
    // The full key is shown once and never stored.
    res.json({ success: true, key: data, secret: key });
  });

  app.delete('/api/api-keys/:id', requireAuth, async (req, res) => {
    await supabase.from('api_keys').update({ revoked_at: new Date() }).eq('id', req.params.id).eq('user_id', req.user.id);
    res.json({ success: true });
  });

  // ---------- Read-only API: /api/v1 ----------
  const v1Limiter = rateLimit({
    windowMs: 10 * 60 * 1000, max: 300, standardHeaders: true, legacyHeaders: false,
    keyGenerator: (req) => {
      const k = String(req.headers['x-api-key'] || req.headers.authorization || '');
      return k ? `key:${crypto.createHash('sha256').update(k).digest('hex').slice(0, 24)}` : ipKeyGenerator(req.ip);
    },
    message: { error: 'Rate limit reached: 300 requests per 10 minutes.' },
  });

  async function requireApiKey(req, res, next) {
    const auth = String(req.headers.authorization || '');
    const key = auth.startsWith('Bearer pdm_') ? auth.slice(7) : String(req.headers['x-api-key'] || '');
    if (!key.startsWith('pdm_')) return res.status(401).json({ error: 'Send your API key as "Authorization: Bearer pdm_…".' });
    const { data } = await supabase.from('api_keys').select('id, user_id, revoked_at').eq('key_hash', hashKey(key)).single();
    if (!data || data.revoked_at) return res.status(401).json({ error: 'Invalid or revoked API key.' });
    req.apiUserId = data.user_id;
    supabase.from('api_keys').update({ last_used_at: new Date() }).eq('id', data.id).then(() => {}, () => {});
    next();
  }

  const range = (q) => ({ from: isDate(q.from) ? q.from : null, to: isDate(q.to) ? q.to : null });
  const v1 = (path, fn) => app.get(`/api/v1/${path}`, v1Limiter, requireApiKey, async (req, res) => {
    try {
      res.json({ data: await fn(req) });
    } catch (error) {
      console.error(`API v1 ${path} failed:`, error);
      res.status(500).json({ error: 'Something went wrong.' });
    }
  });

  v1('properties', async (req) => (await loadPortfolio(supabase, req.apiUserId)).properties
    .map(({ owner_id: _o, ...x }) => x));
  v1('tenants', async (req) => (await loadPortfolio(supabase, req.apiUserId)).tenants
    .map((t) => ({
      id: t.id, property_id: t.property_id, name: t.name, email: t.email, phone: t.phone, unit: t.unit_label,
      rent_cents: t.rent_amount, rent_due_day: t.rent_due_day, lease_start: t.lease_start_date, lease_end: t.lease_end_date,
      language: t.preferred_language, payment_method: t.payment_method_pref,
    })));
  v1('payments', async (req) => (await loadPortfolio(supabase, req.apiUserId, range(req.query))).payments
    .map((x) => ({ id: x.id, tenant_id: x.tenant_id, date: x.payment_date, amount_cents: x.amount, method: x.payment_method, status: x.status })));
  v1('expenses', async (req) => (await loadPortfolio(supabase, req.apiUserId, range(req.query))).expenses
    .map((x) => ({ id: x.id, property_id: x.property_id, date: x.expense_date, amount_cents: x.amount, category: x.category, t776_line: T776[x.category] || T776.other, notes: x.notes })));
  v1('transactions', async (req) => ledger(await loadPortfolio(supabase, req.apiUserId, range(req.query)), req.query.lang === 'fr' ? 'fr' : 'en')
    .map((r) => ({ ...r, amount_cents: r.amount, amount: undefined })));
}

module.exports = register;
module.exports.ledger = ledger;
module.exports.exportCsv = exportCsv;
module.exports.T776 = T776;
