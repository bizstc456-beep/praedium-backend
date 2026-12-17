// Affiliate partner routes. Logic lives in lib/partners.js.
function register(app, ctx) {
  const { partners, requireAdmin } = ctx;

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
