// Affiliate partner routes. Logic lives in lib/partners.js.
const mail = require('../lib/emailLayout');
function register(app, ctx) {
  const { partners, requireAdmin, sendEmail, escapeHtml } = ctx;
  const SITE = 'https://praedium.pro';
  const APP = (process.env.FRONTEND_URL || 'https://app.praedium.pro').split(',')[0].trim().replace(/\/$/, '');

  // The email a partner gets with their two links, in French or English.
  function partnerLinksEmail(p, lang) {
    const fr = lang !== 'en';
    const name = escapeHtml(String(p.name || '').trim());
    const link = `${SITE}/?partner=${encodeURIComponent(p.code)}`;
    const stats = `${APP}/partner/${encodeURIComponent(p.stats_token)}`;
    const amount = (p.bounty_cents || 0) / 100;
    const money = fr
      ? `${amount.toLocaleString('fr-CA', { maximumFractionDigits: 2 })}&nbsp;$`
      : `$${amount.toLocaleString('en-CA', { maximumFractionDigits: 2 })}`;
    const T = fr ? {
      subject: 'Vos liens de partenaire Praedium',
      hi: `Bonjour ${name},`,
      thanks: 'Merci d’être partenaire de Praedium! Voici vos liens.',
      shareTitle: 'Votre lien à partager',
      deal: 'Les propriétaires qui s’inscrivent avec ce lien obtiennent 50&nbsp;% de rabais sur leurs 3 premiers mois payés, après l’essai gratuit de 30 jours.',
      bounty: `Vous recevez <strong>${money}</strong> pour chaque propriétaire, une seule fois, dès que son premier mois payé passe (environ un mois après son inscription), peu importe le forfait choisi.`,
      statsTitle: 'Vos résultats',
      statsText: 'Inscriptions, essais en cours, primes gagnées et versées, mis à jour en temps réel. Gardez ce lien privé.',
      statsBtn: 'Voir mes résultats',
      questions: 'Des questions? Répondez simplement à ce courriel.',
    } : {
      subject: 'Your Praedium partner links',
      hi: `Hi ${name},`,
      thanks: 'Thanks for partnering with Praedium! Here are your links.',
      shareTitle: 'Your link to share',
      deal: 'Landlords who sign up through it get 50% off their first 3 paid months, after the 30-day free trial.',
      bounty: `You earn <strong>${money}</strong> for each landlord, once, as soon as their first paid month goes through (about a month after they sign up), whatever plan they choose.`,
      statsTitle: 'Your results',
      statsText: 'Signups, trials, bounties earned and paid, updated live. Keep this link private.',
      statsBtn: 'See my results',
      questions: 'Questions? Just reply to this email.',
    };
    const html = mail.renderEmail({
      lang: fr ? 'fr' : 'en',
      eyebrow: fr ? 'Partenaire Praedium' : 'Praedium partner',
      title: fr ? 'Vos liens de partenaire' : 'Your partner links',
      blocks: [
        mail.p(T.hi),
        mail.p(T.thanks),
        mail.p(`<strong>${T.shareTitle}</strong>`),
        `<tr><td style="padding:0 0 16px 0;"><p style="margin:0;padding:12px 14px;background-color:#f8f3e8;border-radius:8px;font-family:Menlo,Consolas,monospace;font-size:13px;line-height:1.5;color:#1c1711;word-break:break-all;">${escapeHtml(link)}</p></td></tr>`,
        mail.list([T.deal, T.bounty]),
        mail.divider(),
        mail.p(`<strong>${T.statsTitle}</strong><br>${T.statsText}`),
        mail.button(T.statsBtn, stats),
        mail.p(`${fr ? 'Merci!' : 'Thank you!'}<br>Félix Chaput<br>${fr ? 'Fondateur, Praedium' : 'Founder, Praedium'}`),
      ],
      footer: T.questions,
    });
    return { subject: T.subject, html };
  }

  // Public, no login: a partner's own results, counts and dates only.
  app.get('/api/public/partner/:token', async (req, res) => {
    try {
      const stats = await partners.statsForToken(req.params.token);
      if (!stats) return res.status(404).json({ error: 'This partner link doesn’t exist.' });
      res.set('Cache-Control', 'no-store');
      res.json({ success: true, partner: stats });
    } catch (err) {
      console.error('Partner stats failed:', err.message);
      res.status(500).json({ error: 'Your stats could not be loaded. Try again in a moment.' });
    }
  });

  // Public: the partner's display name for a code, so the signup page can
  // say who invited the landlord. Active partners only.
  app.get('/api/public/partner-code/:code', async (req, res) => {
    try {
      const p = await partners.findActive(req.params.code);
      if (!p) return res.status(404).json({ error: 'Unknown partner code.' });
      res.set('Cache-Control', 'public, max-age=300');
      res.json({ success: true, code: p.code, name: p.name });
    } catch (err) {
      res.status(404).json({ error: 'Unknown partner code.' });
    }
  });

  app.get('/api/admin/partners', requireAdmin, async (req, res) => {
    try {
      res.json({ success: true, partners: await partners.listForAdmin() });
    } catch (err) {
      console.error('Admin partners list failed:', err.message);
      res.status(500).json({ error: 'Partners could not be loaded. Has sql/partners.sql been run?' });
    }
  });

  app.post('/api/admin/partners', requireAdmin, async (req, res) => {
    try {
      const partner = await partners.create(req.body || {});
      res.json({ success: true, partner });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'The partner could not be created.' });
      if (!err.status) console.error('Admin partner create failed:', err.message);
    }
  });

  app.post('/api/admin/partners/:id/active', requireAdmin, async (req, res) => {
    try {
      res.json({ success: true, partner: await partners.setActive(req.params.id, req.body && req.body.active) });
    } catch (err) {
      console.error('Admin partner toggle failed:', err.message);
      res.status(500).json({ error: 'The partner could not be updated.' });
    }
  });

  // Emails the partner their share link and private stats link.
  app.post('/api/admin/partners/:id/send-links', requireAdmin, async (req, res) => {
    try {
      const p = await partners.getById(req.params.id);
      if (!p) return res.status(404).json({ error: 'Partner not found.' });
      const to = String(p.email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
        return res.status(400).json({ error: 'Add an email address for this partner first.' });
      }
      const lang = req.body && req.body.lang === 'en' ? 'en' : 'fr';
      const { subject, html } = partnerLinksEmail(p, lang);
      const result = await sendEmail(to, subject, html, null, { replyTo: 'support@praedium.pro' });
      if (!result || result.error) {
        console.error('Partner links email failed:', result && result.error);
        return res.status(502).json({ error: 'The email could not be sent. Try again in a moment.' });
      }
      res.json({ success: true, sent_to: to, lang });
    } catch (err) {
      console.error('Partner links email failed:', err.message);
      res.status(500).json({ error: 'The email could not be sent. Try again in a moment.' });
    }
  });

  app.post('/api/admin/partners/:id/mark-paid', requireAdmin, async (req, res) => {
    try {
      res.json({ success: true, ...(await partners.markPaid(req.params.id)) });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not mark the bounties as paid.' });
      if (!err.status) console.error('Admin partner mark-paid failed:', err.message);
    }
  });
}

module.exports = register;
