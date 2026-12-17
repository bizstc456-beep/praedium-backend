// Affiliate partners (podcasts, investor clubs, brokers, accountants).
//
// - A partner gets a link: https://praedium.pro/?partner=CODE (or straight
//   to app.praedium.pro/register?partner=CODE). The site passes the code to
//   the app, the app sends it with the signup, and it's saved on the
//   landlord's customers row (partner_code).
// - Landlords who come through a partner get 50% off their first 3 paid
//   months, at any time, with the normal 30-day trial (lib/founding.js
//   partnerDiscountFor). No price lock: they aren't marked founding_member,
//   so a future price increase can move them to the new price.
// - The partner earns a one-time bounty (default $50, any plan) when that
//   landlord's FIRST paid invoice succeeds, i.e. after the 30-day trial.
// - Each partner has a private stats page (by stats_token, no login) that
//   shows counts and dates only, never who signed up (Law 25).
// Needs sql/partners.sql. Until it runs, every function here fails softly.

const crypto = require('crypto');

const DEFAULT_BOUNTY_CENTS = 5000;

function normalizeCode(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
}

function codeFromName(name) {
  const base = String(name || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z0-9]+/g, '')
    .slice(0, 10);
  return base || 'PARTNER';
}

function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function createPartners({ supabase }) {
  async function findActive(code) {
    const c = normalizeCode(code);
    if (!c) return null;
    const { data, error } = await supabase.from('partners').select('id, code, name, active').eq('code', c).maybeSingle();
    if (error || !data || !data.active) return null;
    return data;
  }

  // Saves the partner on a brand-new account. Unknown or inactive codes are
  // ignored: the code comes from a link, not from something the person typed.
  async function attachToNewAccount(userId, code) {
    try {
      const partner = await findActive(code);
      if (!partner) return null;
      const { error } = await supabase.from('customers').update({ partner_code: partner.code }).eq('user_id', userId);
      if (error) throw error;
      return partner.code;
    } catch (err) {
      console.error('Partners: could not save the partner on signup:', err.message);
      return null;
    }
  }

  async function codeForUser(userId) {
    try {
      const { data, error } = await supabase.from('customers').select('partner_code').eq('user_id', userId).maybeSingle();
      if (error) return null;
      return (data && data.partner_code) || null;
    } catch (err) {
      return null;
    }
  }

  // Call on every invoice.payment_succeeded. The first paid invoice of a
  // partner-referred landlord earns the partner's bounty, once.
  async function afterInvoicePaid(invoice) {
    try {
      if (!invoice || !invoice.customer || !(invoice.amount_paid > 0)) return;
      const { data: c, error } = await supabase
        .from('customers')
        .select('user_id, partner_code, partner_bounty_status')
        .eq('stripe_customer_id', invoice.customer)
        .maybeSingle();
      if (error || !c || !c.partner_code || c.partner_bounty_status) return;
      const { data: partner } = await supabase.from('partners').select('bounty_cents').eq('code', c.partner_code).maybeSingle();
      const cents = partner && Number.isFinite(partner.bounty_cents) ? partner.bounty_cents : DEFAULT_BOUNTY_CENTS;
      const { error: upErr } = await supabase
        .from('customers')
        .update({ partner_bounty_status: 'earned', partner_bounty_cents: cents, partner_bounty_earned_at: new Date().toISOString() })
        .eq('user_id', c.user_id)
        .is('partner_bounty_status', null);
      if (upErr) throw upErr;
      console.log(`Partners: bounty earned for partner ${c.partner_code}`);
    } catch (err) {
      console.error('Partners: could not record the bounty:', err.message);
    }
  }

  function summarize(rows) {
    const s = { signups: 0, trialing: 0, paying: 0, earned_cents: 0, paid_cents: 0, owed_cents: 0 };
    for (const r of rows) {
      s.signups += 1;
      if (r.partner_bounty_status === 'earned' || r.partner_bounty_status === 'paid') {
        s.paying += 1;
        s.earned_cents += r.partner_bounty_cents || 0;
        if (r.partner_bounty_status === 'paid') s.paid_cents += r.partner_bounty_cents || 0;
        else s.owed_cents += r.partner_bounty_cents || 0;
      } else if (r.subscription_status === 'trialing') {
        s.trialing += 1;
      }
    }
    return s;
  }

  function referralStatus(r) {
    if (r.partner_bounty_status === 'paid') return 'paid';
    if (r.partner_bounty_status === 'earned') return 'earned';
    if (r.subscription_status === 'trialing') return 'trial';
    if (r.subscription_status === 'canceled' || r.subscription_status === 'cancelled') return 'cancelled';
    if (!r.subscription_status) return 'signed_up';
    return 'other';
  }

  async function referralsFor(code) {
    const { data, error } = await supabase
      .from('customers')
      .select('created_at, subscription_status, partner_bounty_status, partner_bounty_cents, partner_bounty_earned_at, partner_bounty_paid_at')
      .eq('partner_code', code)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  // Public stats page. Counts and dates only.
  async function statsForToken(token) {
    const t = String(token || '').trim();
    if (!t || t.length < 16) return null;
    const { data: partner, error } = await supabase
      .from('partners')
      .select('name, code, bounty_cents, active')
      .eq('stats_token', t)
      .maybeSingle();
    if (error || !partner) return null;
    const rows = await referralsFor(partner.code);
    return {
      name: partner.name,
      code: partner.code,
      active: partner.active,
      bounty_cents: partner.bounty_cents,
      ...summarize(rows),
      referrals: rows.map((r) => ({
        signed_up_at: r.created_at,
        status: referralStatus(r),
        bounty_cents: r.partner_bounty_status ? (r.partner_bounty_cents || 0) : null,
        earned_at: r.partner_bounty_earned_at,
        paid_at: r.partner_bounty_paid_at,
      })),
    };
  }

  async function listForAdmin() {
    const { data: partners, error } = await supabase
      .from('partners')
      .select('id, name, email, code, stats_token, bounty_cents, active, notes, created_at')
      .order('created_at', { ascending: false });
    if (error) throw error;
    const { data: rows, error: rErr } = await supabase
      .from('customers')
      .select('partner_code, subscription_status, partner_bounty_status, partner_bounty_cents')
      .not('partner_code', 'is', null);
    if (rErr) throw rErr;
    const byCode = {};
    for (const r of rows || []) (byCode[r.partner_code] = byCode[r.partner_code] || []).push(r);
    return (partners || []).map((p) => ({ ...p, ...summarize(byCode[p.code] || []) }));
  }

  async function create({ name, email, code, bounty_cents, notes }) {
    const cleanName = String(name || '').trim().slice(0, 120);
    if (!cleanName) { const e = new Error('Enter the partner’s name.'); e.status = 400; throw e; }
    let base = normalizeCode(code) || codeFromName(cleanName);
    let candidate = base;
    for (let i = 2; i < 50; i += 1) {
      const { data: taken } = await supabase.from('partners').select('id').eq('code', candidate).maybeSingle();
      if (!taken) break;
      if (normalizeCode(code)) { const e = new Error('That code is already used by another partner.'); e.status = 409; throw e; }
      candidate = `${base}${i}`;
    }
    const cents = Number.isFinite(Number(bounty_cents)) && Number(bounty_cents) >= 0 ? Math.round(Number(bounty_cents)) : DEFAULT_BOUNTY_CENTS;
    const { data, error } = await supabase.from('partners').insert([{
      name: cleanName,
      email: String(email || '').trim().slice(0, 200) || null,
      code: candidate,
      stats_token: newToken(),
      bounty_cents: cents,
      notes: String(notes || '').trim().slice(0, 1000) || null,
      active: true,
    }]).select('*').single();
    if (error) throw error;
    return data;
  }

  async function setActive(id, active) {
    const { data, error } = await supabase.from('partners').update({ active: !!active }).eq('id', id).select('*').single();
    if (error) throw error;
    return data;
  }

  // Marks every earned (unpaid) bounty of this partner as paid.
  async function markPaid(id) {
    const { data: partner, error } = await supabase.from('partners').select('code').eq('id', id).single();
    if (error || !partner) { const e = new Error('Partner not found.'); e.status = 404; throw e; }
    const { data, error: upErr } = await supabase
      .from('customers')
      .update({ partner_bounty_status: 'paid', partner_bounty_paid_at: new Date().toISOString() })
      .eq('partner_code', partner.code)
      .eq('partner_bounty_status', 'earned')
      .select('partner_bounty_cents');
    if (upErr) throw upErr;
    const cents = (data || []).reduce((s, r) => s + (r.partner_bounty_cents || 0), 0);
    return { count: (data || []).length, cents };
  }

  async function getById(id) {
    const { data, error } = await supabase.from('partners').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  }

  return { getById, findActive, attachToNewAccount, codeForUser, afterInvoicePaid, statsForToken, listForAdmin, create, setActive, markPaid };
}

module.exports = { createPartners, normalizeCode, codeFromName, DEFAULT_BOUNTY_CENTS };
