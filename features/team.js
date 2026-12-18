// Team members. A landlord (the account owner) invites people by email as a
// "manager" (can do everything in the app except billing, team and account
// settings) or a "viewer" (read-only). A teammate signs in with their own
// login, and the server then acts as the account owner for them: requireAuth
// swaps req.user.id for the owner's id, so every existing route works on the
// owner's data without changes.
const mail = require('../lib/emailLayout');
const crypto = require('crypto');

const ROLES = ['manager', 'viewer'];
const MAX_MEMBERS = 10;
const CACHE_MS = 60 * 1000;

// Routes that always run as the real signed-in person (never remapped).
const OWN_IDENTITY = [/^\/api\/account(\/|$)/, /^\/api\/auth\//, /^\/api\/team(\/|$)/, /^\/api\/admin(\/|$)/];
// Owner-only: billing changes, checkout, referrals, account deletion/export.
const OWNER_ONLY = [
  /^\/api\/billing\/(cancel|change-plan|resume|invoices)/, /^\/api\/create-checkout-session/, /^\/api\/referral(\/|$)/,
  /^\/api\/account\/(delete-request|export|cancel-deletion)/, /^\/api\/etransfer\/settings/, /^\/api\/api-keys(\/|$)/,
];
// Viewers may still send these non-GET requests (they don't change data).
const VIEWER_ALLOWED = [/^\/api\/assistant$/, /^\/api\/account$/, /^\/api\/team\/accept$/];

function createTeamAccess(supabase) {
  const cache = new Map();

  async function membershipFor(userId) {
    const hit = cache.get(userId);
    if (hit && hit.exp > Date.now()) return hit.value;
    let value = null;
    try {
      const { data } = await supabase.from('team_members')
        .select('id, owner_user_id, role, email, name, preferred_language')
        .eq('member_user_id', userId).eq('status', 'active').limit(1);
      value = data && data[0] ? data[0] : null;
    } catch (_) {
      value = null; // table not created yet: nobody is a teammate
    }
    cache.set(userId, { value, exp: Date.now() + CACHE_MS });
    return value;
  }

  // Called by requireAuth after the session is verified. Returns null to let
  // the request through, or [status, message] to refuse it.
  async function apply(req, user) {
    const m = await membershipFor(user.id);
    if (!m) return null;
    const path = req.originalUrl.split('?')[0];
    req.teamMember = { ...m, member_user_id: user.id };
    if (OWNER_ONLY.some((r) => r.test(path))) return [403, 'Only the account owner can do this.'];
    if (m.role === 'viewer' && req.method !== 'GET' && req.method !== 'HEAD' && !VIEWER_ALLOWED.some((r) => r.test(path))) {
      return [403, 'Your access is view-only. Ask the account owner if you need to make changes.'];
    }
    if (OWN_IDENTITY.some((r) => r.test(path))) return null;
    // Act as the account owner.
    req.user = { ...user, id: m.owner_user_id };
    Object.keys(req.params || {}).forEach((k) => { if (req.params[k] === user.id) req.params[k] = m.owner_user_id; });
    if (req.body && req.body.user_id === user.id) req.body.user_id = m.owner_user_id;
    if (req.query && req.query.user_id === user.id) req.query.user_id = m.owner_user_id;
    return null;
  }

  return { apply, membershipFor, forget: (userId) => cache.delete(userId), clear: () => cache.clear() };
}

// Routes that must be registered before server.js's own /api/account routes:
// a teammate has no customers row, so their account page shows their own
// name, email and language from team_members instead.
function registerEarly(app, { supabase, requireAuth }) {
  app.get('/api/account', requireAuth, async (req, res, next) => {
    if (!req.teamMember) return next();
    const { data: owner } = await supabase.from('customers').select('name, email').eq('user_id', req.teamMember.owner_user_id).single();
    res.json({
      name: req.teamMember.name || null,
      email: req.user.email,
      preferred_language: req.teamMember.preferred_language || null,
      team_member: { role: req.teamMember.role, owner_name: owner ? (owner.name || owner.email) : null },
    });
  });
  app.put('/api/account', requireAuth, async (req, res, next) => {
    if (!req.teamMember) return next();
    const updates = {};
    const b = req.body || {};
    if (b.preferred_language === 'en' || b.preferred_language === 'fr') updates.preferred_language = b.preferred_language;
    if (typeof b.name === 'string') updates.name = b.name.trim().slice(0, 120) || null;
    if (Object.keys(updates).length) await supabase.from('team_members').update(updates).eq('id', req.teamMember.id);
    res.json({ success: true });
  });
}

function register(app, ctx) {
  const { supabase, requireAuth, rateLimit, sendEmail, escapeHtml, getLandlordDisplayName, teamAccess } = ctx;
  const ownerOnly = (req, res) => {
    if (req.teamMember) { res.status(403).json({ error: 'Only the account owner can manage the team.' }); return false; }
    return true;
  };
  const inviteLink = (token) => `https://app.praedium.pro/join/${token}`;

  async function sendInvite(row, ownerId) {
    const ownerName = (await getLandlordDisplayName(ownerId)) || 'Praedium';
    const fr = row.preferred_language !== 'en';
    const roleTxt = row.role === 'viewer' ? (fr ? 'en lecture seule' : 'with view-only access') : (fr ? 'comme gestionnaire' : 'as a manager');
    await sendEmail(row.email,
      fr ? `${ownerName} vous invite sur Praedium` : `${ownerName} invited you to Praedium`,
      mail.renderEmail({
        lang: fr ? 'fr' : 'en',
        preheader: fr ? `${ownerName} vous invite sur Praedium` : `${ownerName} invited you to Praedium`,
        eyebrow: fr ? 'Invitation d’équipe' : 'Team invitation',
        title: fr ? `${ownerName} vous invite sur Praedium` : `${ownerName} invited you to Praedium`,
        blocks: [
          mail.greeting(fr ? 'fr' : 'en', row.name ? row.name.split(' ')[0] : ''),
          mail.p(fr ? `<strong>${escapeHtml(ownerName)}</strong> vous invite à rejoindre son compte Praedium ${roleTxt}.` : `<strong>${escapeHtml(ownerName)}</strong> invited you to join their Praedium account ${roleTxt}.`),
          mail.button(fr ? 'Accepter l’invitation' : 'Accept the invitation', inviteLink(row.invite_token)),
          mail.note(fr ? 'Ce lien est personnel. Il expire dans 14 jours.' : 'This link is personal. It expires in 14 days.'),
        ],
      }));
  }

  app.get('/api/team', requireAuth, async (req, res) => {
    if (!ownerOnly(req, res)) return;
    const { data, error } = await supabase.from('team_members')
      .select('id, email, name, role, status, invited_at, accepted_at')
      .eq('owner_user_id', req.user.id).neq('status', 'revoked').order('invited_at');
    if (error) return res.status(500).json({ error: 'Could not load your team. The database update for team members may not be applied yet.' });
    res.json({ success: true, members: data || [] });
  });

  app.post('/api/team/invite', requireAuth, async (req, res) => {
    if (!ownerOnly(req, res)) return;
    try {
      const b = req.body || {};
      const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
      const role = ROLES.includes(b.role) ? b.role : 'manager';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email.' });
      if (email === String(req.user.email || '').toLowerCase()) return res.status(400).json({ error: 'That’s your own email.' });
      const { data: existing } = await supabase.from('team_members').select('id, status').eq('owner_user_id', req.user.id).neq('status', 'revoked');
      if ((existing || []).length >= MAX_MEMBERS) return res.status(400).json({ error: `Up to ${MAX_MEMBERS} team members.` });
      const { data: dup } = await supabase.from('team_members').select('id').eq('owner_user_id', req.user.id).eq('email', email).neq('status', 'revoked').limit(1);
      if (dup && dup.length) return res.status(409).json({ error: 'This person is already on your team.' });
      const { data: owner } = await supabase.from('customers').select('preferred_language').eq('user_id', req.user.id).single();
      const row = {
        owner_user_id: req.user.id,
        email,
        name: String(b.name || '').trim().slice(0, 120) || null,
        role,
        status: 'invited',
        invite_token: crypto.randomBytes(24).toString('base64url'),
        invited_at: new Date(),
        preferred_language: (owner && owner.preferred_language) || 'fr',
      };
      const { data, error } = await supabase.from('team_members').insert([row]).select('id, email, name, role, status, invited_at, invite_token, preferred_language').single();
      if (error) return res.status(500).json({ error: 'Could not send the invitation. The database update for team members may not be applied yet.' });
      try { await sendInvite(data, req.user.id); } catch (e) { console.error('Team invite email failed:', e.message); }
      const { invite_token: _t, preferred_language: _l, ...member } = data;
      res.json({ success: true, member });
    } catch (error) {
      res.status(500).json({ error: 'Could not send the invitation.' });
    }
  });

  app.post('/api/team/:id/resend', requireAuth, async (req, res) => {
    if (!ownerOnly(req, res)) return;
    const { data: m } = await supabase.from('team_members').select('*').eq('id', req.params.id).eq('owner_user_id', req.user.id).single();
    if (!m || m.status !== 'invited') return res.status(404).json({ error: 'Invitation not found.' });
    const token = crypto.randomBytes(24).toString('base64url');
    const { data } = await supabase.from('team_members').update({ invite_token: token, invited_at: new Date() }).eq('id', m.id).select('*').single();
    try { await sendInvite(data, req.user.id); } catch (e) { return res.status(500).json({ error: 'Could not send the email.' }); }
    res.json({ success: true });
  });

  app.put('/api/team/:id', requireAuth, async (req, res) => {
    if (!ownerOnly(req, res)) return;
    const role = req.body && req.body.role;
    if (!ROLES.includes(role)) return res.status(400).json({ error: 'Unknown role.' });
    const { data, error } = await supabase.from('team_members').update({ role }).eq('id', req.params.id).eq('owner_user_id', req.user.id).select('id, member_user_id, role').single();
    if (error || !data) return res.status(404).json({ error: 'Team member not found.' });
    if (data.member_user_id) teamAccess.forget(data.member_user_id);
    res.json({ success: true });
  });

  app.delete('/api/team/:id', requireAuth, async (req, res) => {
    if (!ownerOnly(req, res)) return;
    const { data } = await supabase.from('team_members').update({ status: 'revoked', invite_token: null })
      .eq('id', req.params.id).eq('owner_user_id', req.user.id).select('member_user_id').single();
    if (!data) return res.status(404).json({ error: 'Team member not found.' });
    if (data.member_user_id) teamAccess.forget(data.member_user_id);
    res.json({ success: true });
  });

  // Who am I? Lets the app hide owner-only pages for teammates.
  app.get('/api/team/me', requireAuth, async (req, res) => {
    if (!req.teamMember) return res.json({ success: true, member: null });
    const ownerName = await getLandlordDisplayName(req.teamMember.owner_user_id);
    res.json({ success: true, member: { role: req.teamMember.role, owner_name: ownerName } });
  });

  // ---------- Joining ----------
  const joinLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

  async function inviteByToken(token) {
    const t = String(token || '');
    if (t.length < 20) return null;
    const { data } = await supabase.from('team_members').select('*').eq('invite_token', t).eq('status', 'invited').single();
    if (!data) return null;
    if (Date.now() - new Date(data.invited_at).getTime() > 14 * 86400000) return null;
    return data;
  }

  async function hasOwnAccount(userId) {
    const { data } = await supabase.from('customers').select('user_id').eq('user_id', userId).limit(1);
    return !!(data && data.length);
  }

  async function activate(invite, userId) {
    const { error } = await supabase.from('team_members').update({
      member_user_id: userId, status: 'active', accepted_at: new Date(), invite_token: null,
    }).eq('id', invite.id);
    teamAccess.forget(userId);
    return !error;
  }

  app.get('/api/team/invite/:token', joinLimiter, async (req, res) => {
    const inv = await inviteByToken(req.params.token);
    if (!inv) return res.status(404).json({ error: 'This invitation is no longer valid. Ask for a new one.' });
    res.json({ success: true, invite: { email: inv.email, name: inv.name, role: inv.role, owner_name: await getLandlordDisplayName(inv.owner_user_id), preferred_language: inv.preferred_language } });
  });

  // New person: create their login (the invite email proves they own the address).
  app.post('/api/team/join', joinLimiter, async (req, res) => {
    try {
      const inv = await inviteByToken(req.body && req.body.token);
      if (!inv) return res.status(404).json({ error: 'This invitation is no longer valid. Ask for a new one.' });
      const password = String((req.body && req.body.password) || '');
      if (password.length < 8) return res.status(400).json({ error: 'Choose a password of at least 8 characters.' });
      const { data: created, error } = await supabase.auth.admin.createUser({
        email: inv.email, password, email_confirm: true, user_metadata: { name: inv.name || null, team_member: true },
      });
      if (error || !created || !created.user) {
        if (/already|registered|exists/i.test((error && error.message) || '')) {
          return res.status(409).json({ error: 'This email already has a login. Sign in to accept the invitation.', code: 'exists' });
        }
        console.error('Team join createUser failed:', error && error.message);
        return res.status(500).json({ error: 'Could not create your login.' });
      }
      if (!(await activate(inv, created.user.id))) return res.status(500).json({ error: 'Could not join the team.' });
      res.json({ success: true, email: inv.email });
    } catch (error) {
      res.status(500).json({ error: 'Could not join the team.' });
    }
  });

  // Existing login: accept while signed in.
  app.post('/api/team/accept', requireAuth, async (req, res) => {
    const inv = await inviteByToken(req.body && req.body.token);
    if (!inv) return res.status(404).json({ error: 'This invitation is no longer valid. Ask for a new one.' });
    const actualId = req.teamMember ? req.teamMember.member_user_id : req.user.id;
    if (String(req.user.email || '').toLowerCase() !== inv.email) {
      return res.status(403).json({ error: `This invitation is for ${inv.email}. Sign in with that email.` });
    }
    if (req.teamMember) return res.status(409).json({ error: 'This login is already part of a team.' });
    if (await hasOwnAccount(actualId)) {
      return res.status(409).json({ error: 'This email already has its own Praedium account. Ask to be invited with a different email.' });
    }
    if (!(await activate(inv, actualId))) return res.status(500).json({ error: 'Could not join the team.' });
    res.json({ success: true });
  });
}

module.exports = register;
module.exports.createTeamAccess = createTeamAccess;
module.exports.registerEarly = registerEarly;
module.exports.ROLES = ROLES;
