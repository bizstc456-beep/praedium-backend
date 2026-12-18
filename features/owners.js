// Owner portal for property managers: owners, which buildings they own,
// monthly statements (rent, expenses, management fee, net), payouts, and a
// private read-only link the owner can open without an account.
const crypto = require('crypto');
const mail = require('../lib/emailLayout');
const { loadPortfolio } = require('./portfolio');
const { computeStatement, buildOwnerStatementPdf, monthRange } = require('../lib/ownerStatement');

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const newToken = () => crypto.randomBytes(24).toString('base64url');
const FR_MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function periodLabel(month, lang) {
  const [y, m] = month.split('-').map(Number);
  return lang === 'fr' ? `${FR_MONTHS[m - 1]} ${y}` : `${EN_MONTHS[m - 1]} ${y}`;
}

module.exports = function registerOwners(app, ctx) {
  const { supabase, requireAuth, requireActiveBilling, rateLimit, sendEmail, escapeHtml, formatCentsCAD, formatLongDate, getLandlordDisplayName, quebecToday } = ctx;

  async function owned(userId, id) {
    const { data } = await supabase.from('owners').select('*').eq('id', id).single();
    return data && data.user_id === userId ? data : null;
  }

  async function statementFor(owner, month) {
    const range = monthRange(month);
    const { data: props } = await supabase.from('properties').select('id').eq('user_id', owner.user_id).eq('owner_id', owner.id);
    const ids = (props || []).map((p) => p.id);
    const data = await loadPortfolio(supabase, owner.user_id, { from: range.from, to: range.to, propertyIds: ids });
    const { data: payouts } = await supabase.from('owner_payouts').select('*').eq('owner_id', owner.id).gte('payout_date', range.from).lte('payout_date', range.to);
    return computeStatement({ ...data, payouts: payouts || [] }, range, owner.management_fee_pct);
  }

  function currentMonth() { return quebecToday().slice(0, 7); }
  function cleanMonth(m) { return monthRange(m) ? m : currentMonth(); }

  async function pdfFor(owner, month, lang) {
    const st = await statementFor(owner, month);
    const managerName = await getLandlordDisplayName(owner.user_id);
    const buf = await buildOwnerStatementPdf(st, {
      lang,
      ownerName: owner.company ? `${owner.name} (${owner.company})` : owner.name,
      managerName,
      periodLabel: periodLabel(month, lang),
      formatMoney: (c) => formatCentsCAD(c, lang),
      formatDate: (d) => formatLongDate(d, lang),
    });
    return { buf, name: `${lang === 'fr' ? 'releve-proprietaire' : 'owner-statement'}-${month}.pdf` };
  }

  function cleanOwner(b) {
    const out = {};
    if (b.name !== undefined) out.name = clip(b.name, 120);
    if (b.company !== undefined) out.company = clip(b.company, 120) || null;
    if (b.email !== undefined) out.email = clip(b.email, 200).toLowerCase() || null;
    if (b.phone !== undefined) out.phone = clip(b.phone, 40) || null;
    if (b.notes !== undefined) out.notes = clip(b.notes, 2000) || null;
    if (b.preferred_language !== undefined) out.preferred_language = b.preferred_language === 'en' ? 'en' : 'fr';
    if (b.management_fee_pct !== undefined) {
      const v = Number(b.management_fee_pct);
      out.management_fee_pct = Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v * 100) / 100)) : 0;
    }
    return out;
  }

  app.get('/api/owners', requireAuth, requireActiveBilling, async (req, res) => {
    const [{ data: owners, error }, { data: props }] = await Promise.all([
      supabase.from('owners').select('*').eq('user_id', req.user.id).order('name'),
      supabase.from('properties').select('id, address, city, owner_id').eq('user_id', req.user.id),
    ]);
    if (error) return res.status(500).json({ error: 'Could not load owners. The database update for the owner portal may not be applied yet.' });
    res.json({
      success: true,
      owners: (owners || []).map((o) => ({ ...o, property_ids: (props || []).filter((p) => p.owner_id === o.id).map((p) => p.id) })),
      properties: (props || []).map((p) => ({ id: p.id, address: [p.address, p.city].filter(Boolean).join(', '), owner_id: p.owner_id || null })),
    });
  });

  app.post('/api/owners', requireAuth, requireActiveBilling, async (req, res) => {
    const row = cleanOwner(req.body || {});
    if (!row.name) return res.status(400).json({ error: 'Enter the owner’s name.' });
    if (row.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) return res.status(400).json({ error: 'Enter a valid email.' });
    const { data, error } = await supabase.from('owners').insert([{ ...row, user_id: req.user.id, share_token: newToken() }]).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the owner. The database update for the owner portal may not be applied yet.' });
    res.json({ success: true, owner: data });
  });

  app.put('/api/owners/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const updates = cleanOwner(req.body || {});
    if (updates.name === '') return res.status(400).json({ error: 'Enter the owner’s name.' });
    const { data, error } = await supabase.from('owners').update(updates).eq('id', o.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the owner.' });
    res.json({ success: true, owner: data });
  });

  app.delete('/api/owners/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    await supabase.from('properties').update({ owner_id: null }).eq('owner_id', o.id).eq('user_id', req.user.id);
    await supabase.from('owner_payouts').delete().eq('owner_id', o.id);
    await supabase.from('owners').delete().eq('id', o.id);
    res.json({ success: true });
  });

  // Which buildings belong to this owner. body { property_ids: [] }
  app.put('/api/owners/:id/properties', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const wanted = Array.isArray(req.body && req.body.property_ids) ? req.body.property_ids.map(String) : [];
    const { data: props } = await supabase.from('properties').select('id, owner_id').eq('user_id', req.user.id);
    const mine = (props || []);
    const add = mine.filter((p) => wanted.includes(String(p.id))).map((p) => p.id);
    const remove = mine.filter((p) => p.owner_id === o.id && !wanted.includes(String(p.id))).map((p) => p.id);
    if (remove.length) await supabase.from('properties').update({ owner_id: null }).in('id', remove);
    if (add.length) {
      const { error } = await supabase.from('properties').update({ owner_id: o.id }).in('id', add);
      if (error) return res.status(500).json({ error: 'Could not save. The database update for the owner portal may not be applied yet.' });
    }
    res.json({ success: true, property_ids: add });
  });

  app.post('/api/owners/:id/link', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const { data } = await supabase.from('owners').update({ share_token: newToken() }).eq('id', o.id).select('*').single();
    res.json({ success: true, owner: data });
  });

  app.get('/api/owners/:id/statement', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const month = cleanMonth(req.query.month);
    res.json({ success: true, month, statement: await statementFor(o, month) });
  });

  app.get('/api/owners/:id/statement/pdf', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const o = await owned(req.user.id, req.params.id);
      if (!o) return res.status(404).json({ error: 'Owner not found.' });
      const lang = req.query.lang === 'en' || req.query.lang === 'fr' ? req.query.lang : (o.preferred_language || 'fr');
      const { buf, name } = await pdfFor(o, cleanMonth(req.query.month), lang);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(buf);
    } catch (error) {
      console.error('Owner statement PDF failed:', error);
      res.status(500).json({ error: 'Could not build the statement.' });
    }
  });

  app.post('/api/owners/:id/statement/email', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const o = await owned(req.user.id, req.params.id);
      if (!o) return res.status(404).json({ error: 'Owner not found.' });
      if (!o.email) return res.status(400).json({ error: 'Add the owner’s email first.' });
      const month = cleanMonth(req.body && req.body.month);
      const lang = o.preferred_language === 'en' ? 'en' : 'fr';
      const { buf, name } = await pdfFor(o, month, lang);
      const manager = (await getLandlordDisplayName(req.user.id)) || 'Praedium';
      const fr = lang === 'fr';
      const link = `https://app.praedium.pro/owner/${o.share_token}`;
      await sendEmail(o.email,
        fr ? `Relevé du propriétaire — ${periodLabel(month, 'fr')}` : `Owner statement — ${periodLabel(month, 'en')}`,
        mail.renderEmail({
          lang,
          eyebrow: fr ? 'Relevé du propriétaire' : 'Owner statement',
          title: periodLabel(month, lang),
          blocks: [
            mail.greeting(lang, o.name.split(' ')[0]),
            mail.p(fr ? `Vous trouverez ci-joint votre relevé pour <strong>${periodLabel(month, 'fr')}</strong>, préparé par ${escapeHtml(manager)}.` : `Attached is your statement for <strong>${periodLabel(month, 'en')}</strong>, prepared by ${escapeHtml(manager)}.`),
            mail.p(fr ? 'Vous pouvez aussi consulter tous vos relevés en tout temps dans votre portail :' : 'You can also see all your statements at any time in your portal:'),
            mail.button(fr ? 'Ouvrir mon portail propriétaire' : 'Open my owner portal', link),
            mail.note(fr ? 'Ce lien est privé : ne le partagez pas.' : 'This link is private: don’t share it.'),
          ],
          footer: fr ? `Envoyé avec Praedium au nom de ${escapeHtml(manager)}.` : `Sent with Praedium on behalf of ${escapeHtml(manager)}.`,
        }),
        [{ filename: name, content: buf }]);
      await supabase.from('owners').update({ last_statement_sent_at: new Date() }).eq('id', o.id);
      res.json({ success: true });
    } catch (error) {
      console.error('Owner statement email failed:', error);
      res.status(500).json({ error: 'Could not send the statement.' });
    }
  });

  // Payouts sent to the owner (recorded by hand)
  app.get('/api/owners/:id/payouts', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const { data } = await supabase.from('owner_payouts').select('*').eq('owner_id', o.id).order('payout_date', { ascending: false }).limit(100);
    res.json({ success: true, payouts: data || [] });
  });

  app.post('/api/owners/:id/payouts', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    const b = req.body || {};
    const amount = Math.round(Number(b.amount));
    if (!(amount > 0) || !isDate(b.payout_date)) return res.status(400).json({ error: 'Enter the date and the amount.' });
    const { data, error } = await supabase.from('owner_payouts').insert([{
      owner_id: o.id, user_id: req.user.id, payout_date: b.payout_date, amount, method: clip(b.method, 40) || null, note: clip(b.note, 300) || null,
    }]).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the payout.' });
    res.json({ success: true, payout: data });
  });

  app.delete('/api/owners/:id/payouts/:payoutId', requireAuth, requireActiveBilling, async (req, res) => {
    const o = await owned(req.user.id, req.params.id);
    if (!o) return res.status(404).json({ error: 'Owner not found.' });
    await supabase.from('owner_payouts').delete().eq('id', req.params.payoutId).eq('owner_id', o.id);
    res.json({ success: true });
  });

  // ---------- Public owner portal (private link) ----------
  const ownerLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });

  async function byToken(token) {
    const t = String(token || '');
    if (t.length < 20) return null;
    const { data } = await supabase.from('owners').select('*').eq('share_token', t).single();
    return data || null;
  }

  app.get('/api/public/owner/:token', ownerLimiter, async (req, res) => {
    try {
      const o = await byToken(req.params.token);
      if (!o) return res.status(404).json({ error: 'This link is no longer valid. Ask your property manager for a new one.' });
      const month = cleanMonth(req.query.month);
      const st = await statementFor(o, month);
      // Year to date, month by month
      const year = month.slice(0, 4);
      const lastMonth = Number(year) === Number(currentMonth().slice(0, 4)) ? Number(currentMonth().slice(5, 7)) : 12;
      const range = { from: `${year}-01-01`, to: monthRange(`${year}-${String(lastMonth).padStart(2, '0')}`).to };
      const { data: props } = await supabase.from('properties').select('id').eq('user_id', o.user_id).eq('owner_id', o.id);
      const data = await loadPortfolio(supabase, o.user_id, { ...range, propertyIds: (props || []).map((p) => p.id) });
      const ytd = computeStatement({ ...data, payouts: [] }, range, o.management_fee_pct);
      const months = [];
      for (let m = 1; m <= lastMonth; m += 1) {
        const key = `${year}-${String(m).padStart(2, '0')}`;
        const one = computeStatement({ ...data, payouts: [] }, monthRange(key), o.management_fee_pct);
        months.push({ month: key, ...one.totals });
      }
      // Tenants' names stay; no contact details are ever shown here.
      res.json({
        success: true,
        owner: { name: o.name, company: o.company, preferred_language: o.preferred_language || 'fr' },
        manager: await getLandlordDisplayName(o.user_id),
        month,
        statement: st,
        ytd: { year: Number(year), totals: ytd.totals, months },
      });
    } catch (error) {
      console.error('Owner portal failed:', error);
      res.status(500).json({ error: 'Could not load your statement.' });
    }
  });

  app.get('/api/public/owner/:token/pdf', ownerLimiter, async (req, res) => {
    try {
      const o = await byToken(req.params.token);
      if (!o) return res.status(404).json({ error: 'This link is no longer valid.' });
      const lang = req.query.lang === 'en' || req.query.lang === 'fr' ? req.query.lang : (o.preferred_language || 'fr');
      const { buf, name } = await pdfFor(o, cleanMonth(req.query.month), lang);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(buf);
    } catch (error) {
      res.status(500).json({ error: 'Could not build the statement.' });
    }
  });
};
