// Move-in / move-out inspections: a room-by-room condition report with
// photos, signed by the landlord and the tenant (on the same device during
// the walk-through, or by the tenant later from their portal), exported as a
// bilingual PDF. A move-out report can be started from the move-in report so
// each item shows its condition at move-in next to its condition today.
const crypto = require('crypto');
const { buildInspectionPdf, cleanRooms, compareMap } = require('../lib/inspectionPdf');
const mail = require('../lib/emailLayout');

const TYPES = ['move_in', 'move_out'];
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// Compares two JSON values regardless of key order (Postgres jsonb reorders keys).
function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
function sameJson(a, b) {
  return stableJson(a) === stableJson(b);
}

module.exports = function registerInspections(app, ctx) {
  const {
    supabase, requireAuth, requireActiveBilling, requireTenantAuth, uploadImage, DOCUMENTS_BUCKET,
    sendEmail, escapeHtml, formatLongDate, quebecToday, getLandlordDisplayName, getLandlordSignature, isPngDataUrl,
  } = ctx;

  async function owned(userId, id) {
    const { data } = await supabase.from('inspections').select('*').eq('id', id).single();
    return data && data.user_id === userId ? data : null;
  }

  async function context(insp) {
    const [{ data: property }, tenantRes] = await Promise.all([
      supabase.from('properties').select('id, address, city, postal_code').eq('id', insp.property_id).single(),
      insp.tenant_id
        ? supabase.from('tenants').select('id, name, email, unit_label, preferred_language').eq('id', insp.tenant_id).single()
        : Promise.resolve({ data: null }),
    ]);
    return { property, tenant: tenantRes.data };
  }

  async function signedMap(rooms) {
    const paths = [];
    (rooms || []).forEach((r) => (r.items || []).forEach((it) => (it.photos || []).forEach((p) => paths.push(p))));
    if (!paths.length) return {};
    const { data } = await supabase.storage.from(DOCUMENTS_BUCKET).createSignedUrls(paths, 3600);
    const map = {};
    (data || []).forEach((d, i) => { if (d.signedUrl) map[paths[i]] = d.signedUrl; });
    return map;
  }

  async function moveInCompare(insp) {
    if (insp.type !== 'move_out' || !insp.compare_to) return {};
    const { data } = await supabase.from('inspections').select('rooms, user_id').eq('id', insp.compare_to).single();
    return data && data.user_id === insp.user_id ? compareMap(data.rooms) : {};
  }

  const isLocked = (insp) => insp.status === 'signed';

  async function buildPdf(insp, langOverride) {
    const { property, tenant } = await context(insp);
    const lang = langOverride === 'fr' || langOverride === 'en'
      ? langOverride
      : (tenant && tenant.preferred_language === 'fr' ? 'fr' : 'en');
    const photos = {};
    const paths = [];
    (insp.rooms || []).forEach((r) => (r.items || []).forEach((it) => (it.photos || []).forEach((p) => paths.push(p))));
    await Promise.all(paths.slice(0, 80).map(async (p) => {
      try {
        const { data } = await supabase.storage.from(DOCUMENTS_BUCKET).download(p);
        if (!data) return;
        const buf = Buffer.from(await data.arrayBuffer());
        // PDFKit embeds JPEG and PNG only.
        const isJpeg = buf[0] === 0xff && buf[1] === 0xd8;
        const isPng = buf[0] === 0x89 && buf[1] === 0x50;
        if (isJpeg || isPng) photos[p] = buf;
      } catch (_) { /* a missing photo shouldn't block the report */ }
    }));
    const landlordName = await getLandlordDisplayName(insp.user_id);
    const fmt = (d) => (d ? formatLongDate(String(d).slice(0, 10), lang) : null);
    const buf = await buildInspectionPdf({
      lang,
      type: insp.type,
      inspection_date: fmt(insp.inspection_date),
      property: property ? [property.address, property.city].filter(Boolean).join(', ') : null,
      unit: insp.unit_label || (tenant && tenant.unit_label) || null,
      tenantName: insp.tenant_name || (tenant && tenant.name) || null,
      landlordName,
      keys: insp.keys_given,
      meters: insp.meter_readings,
      general_notes: insp.general_notes,
      rooms: insp.rooms || [],
      compare: await moveInCompare(insp),
      landlordSignature: insp.landlord_signature,
      tenantSignature: insp.tenant_signature,
      landlordSignedAt: fmt(insp.landlord_signed_at),
      tenantSignedAt: fmt(insp.tenant_signed_at),
      tenantComments: insp.tenant_comments,
    }, photos);
    const name = `${insp.type === 'move_out' ? (lang === 'fr' ? 'inspection-sortie' : 'move-out-inspection') : (lang === 'fr' ? 'inspection-entree' : 'move-in-inspection')}-${String(insp.inspection_date || '').slice(0, 10)}.pdf`;
    return { buf, name, lang, tenant };
  }

  // ---------- Landlord ----------
  app.get('/api/inspections', requireAuth, requireActiveBilling, async (req, res) => {
    const { data, error } = await supabase.from('inspections')
      .select('id, property_id, tenant_id, type, inspection_date, unit_label, tenant_name, status, landlord_signed_at, tenant_signed_at, compare_to, created_at, rooms')
      .eq('user_id', req.user.id).order('inspection_date', { ascending: false }).limit(300);
    if (error) return res.status(500).json({ error: 'Could not load inspections. The database update for inspections may not be applied yet.' });
    const out = (data || []).map(({ rooms, ...i }) => ({
      ...i,
      item_count: (rooms || []).reduce((n, r) => n + (r.items || []).length, 0),
      issue_count: (rooms || []).reduce((n, r) => n + (r.items || []).filter((it) => it.condition === 'poor' || it.condition === 'damaged').length, 0),
    }));
    res.json({ success: true, inspections: out });
  });

  app.post('/api/inspections', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const b = req.body || {};
      if (!TYPES.includes(b.type)) return res.status(400).json({ error: 'Choose move-in or move-out.' });
      const { data: property } = await supabase.from('properties').select('id, user_id').eq('id', b.property_id).single();
      if (!property || property.user_id !== req.user.id) return res.status(404).json({ error: 'Choose one of your properties.' });
      let tenant = null;
      if (b.tenant_id) {
        const { data: t } = await supabase.from('tenants').select('id, name, unit_label, property_id').eq('id', b.tenant_id).single();
        if (!t || String(t.property_id) !== String(property.id)) return res.status(400).json({ error: 'That tenant isn’t in this property.' });
        tenant = t;
      }
      let rooms = cleanRooms(b.rooms);
      let compareTo = null;
      if (b.type === 'move_out' && b.compare_to) {
        const src = await owned(req.user.id, b.compare_to);
        if (src && src.type === 'move_in') {
          compareTo = src.id;
          // Same rooms and items, conditions to fill in again; photos stay with the move-in report.
          rooms = (src.rooms || []).map((r) => ({ ...r, items: (r.items || []).map((it) => ({ ...it, condition: '', notes: '', photos: [] })) }));
        }
      }
      const row = {
        user_id: req.user.id,
        property_id: property.id,
        tenant_id: tenant ? tenant.id : null,
        type: b.type,
        inspection_date: isDate(b.inspection_date) ? b.inspection_date : quebecToday(),
        unit_label: clip(b.unit_label, 40) || (tenant && tenant.unit_label) || null,
        tenant_name: clip(b.tenant_name, 120) || (tenant && tenant.name) || null,
        rooms,
        compare_to: compareTo,
        status: 'draft',
      };
      const { data, error } = await supabase.from('inspections').insert([row]).select('*').single();
      if (error) {
        console.error('Create inspection failed:', error.message);
        return res.status(500).json({ error: 'Could not create the inspection. The database update for inspections may not be applied yet.' });
      }
      res.json({ success: true, inspection: data });
    } catch (error) {
      res.status(500).json({ error: 'Could not create the inspection.' });
    }
  });

  app.get('/api/inspections/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const insp = await owned(req.user.id, req.params.id);
    if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    const { property, tenant } = await context(insp);
    res.json({
      success: true,
      inspection: insp,
      property,
      tenant: tenant ? { id: tenant.id, name: tenant.name, email: tenant.email, preferred_language: tenant.preferred_language } : null,
      photo_urls: await signedMap(insp.rooms),
      compare: await moveInCompare(insp),
    });
  });

  app.put('/api/inspections/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const insp = await owned(req.user.id, req.params.id);
    if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    if (isLocked(insp)) return res.status(409).json({ error: 'This report is signed by both parties and can no longer be changed.' });
    const b = req.body || {};
    const updates = { updated_at: new Date() };
    let unchangedRooms = false;
    if (b.rooms !== undefined) {
      // Keep only photo paths that belong to this inspection.
      const prefix = `${req.user.id}/inspections/${insp.id}/`;
      const norm = (rooms) => cleanRooms(rooms).map((r) => ({ ...r, items: r.items.map((it) => ({ ...it, photos: it.photos.filter((p) => p.startsWith(prefix)) })) }));
      updates.rooms = norm(b.rooms);
      unchangedRooms = sameJson(updates.rooms, norm(insp.rooms || []));
    }
    if (b.inspection_date !== undefined && isDate(b.inspection_date)) updates.inspection_date = b.inspection_date;
    if (b.unit_label !== undefined) updates.unit_label = clip(b.unit_label, 40) || null;
    if (b.tenant_name !== undefined) updates.tenant_name = clip(b.tenant_name, 120) || null;
    if (b.keys_given !== undefined) updates.keys_given = clip(b.keys_given, 500) || null;
    if (b.meter_readings !== undefined) updates.meter_readings = clip(b.meter_readings, 500) || null;
    if (b.general_notes !== undefined) updates.general_notes = clip(b.general_notes, 3000) || null;
    // Content changed after someone signed: the signatures no longer match it.
    // Only a real change counts: saving the same content again (e.g. before
    // the second person signs) must not erase the first signature.
    if (updates.rooms && (insp.landlord_signed_at || insp.tenant_signed_at) && !unchangedRooms) {
      Object.assign(updates, { landlord_signature: null, landlord_signed_at: null, tenant_signature: null, tenant_signed_at: null, status: 'draft' });
    }
    const { data, error } = await supabase.from('inspections').update(updates).eq('id', insp.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the inspection.' });
    res.json({ success: true, inspection: data });
  });

  app.delete('/api/inspections/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const insp = await owned(req.user.id, req.params.id);
    if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    const paths = [];
    (insp.rooms || []).forEach((r) => (r.items || []).forEach((it) => (it.photos || []).forEach((p) => paths.push(p))));
    if (paths.length) await supabase.storage.from(DOCUMENTS_BUCKET).remove(paths);
    await supabase.from('inspections').delete().eq('id', insp.id);
    res.json({ success: true });
  });

  // Photo for one item: multipart with file, room_id, item_id
  app.post('/api/inspections/:id/photos', requireAuth, requireActiveBilling, uploadImage.single('file'), async (req, res) => {
    try {
      const insp = await owned(req.user.id, req.params.id);
      if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
      if (isLocked(insp)) return res.status(409).json({ error: 'This report is signed and can no longer be changed.' });
      if (!req.file) return res.status(400).json({ error: 'No photo received.' });
      const rooms = insp.rooms || [];
      const room = rooms.find((r) => r.id === req.body.room_id);
      const item = room && (room.items || []).find((it) => it.id === req.body.item_id);
      if (!item) return res.status(400).json({ error: 'Save the report before adding photos to a new item.' });
      if ((item.photos || []).length >= 12) return res.status(400).json({ error: 'Up to 12 photos per item.' });
      const ext = (req.file.mimetype.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5);
      const path = `${req.user.id}/inspections/${insp.id}/${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const { error: upErr } = await supabase.storage.from(DOCUMENTS_BUCKET).upload(path, req.file.buffer, { contentType: req.file.mimetype });
      if (upErr) return res.status(500).json({ error: 'Could not upload the photo.' });
      item.photos = [...(item.photos || []), path];
      const { data } = await supabase.from('inspections').update({ rooms, updated_at: new Date() }).eq('id', insp.id).select('*').single();
      const { data: signed } = await supabase.storage.from(DOCUMENTS_BUCKET).createSignedUrl(path, 3600);
      res.json({ success: true, inspection: data, path, url: signed ? signed.signedUrl : null });
    } catch (error) {
      console.error('Inspection photo failed:', error);
      res.status(500).json({ error: 'Could not upload the photo.' });
    }
  });

  app.delete('/api/inspections/:id/photos', requireAuth, requireActiveBilling, async (req, res) => {
    const insp = await owned(req.user.id, req.params.id);
    if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    if (isLocked(insp)) return res.status(409).json({ error: 'This report is signed and can no longer be changed.' });
    const path = String((req.body && req.body.path) || '');
    const rooms = (insp.rooms || []).map((r) => ({ ...r, items: (r.items || []).map((it) => ({ ...it, photos: (it.photos || []).filter((p) => p !== path) })) }));
    if (path.startsWith(`${req.user.id}/inspections/${insp.id}/`)) await supabase.storage.from(DOCUMENTS_BUCKET).remove([path]);
    const { data } = await supabase.from('inspections').update({ rooms, updated_at: new Date() }).eq('id', insp.id).select('*').single();
    res.json({ success: true, inspection: data });
  });

  // Sign on this device. body: { who: 'landlord'|'tenant', signature_png?, use_saved?, name? }
  app.post('/api/inspections/:id/sign', requireAuth, requireActiveBilling, async (req, res) => {
    const insp = await owned(req.user.id, req.params.id);
    if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
    const b = req.body || {};
    let sig = b.signature_png;
    if (b.who === 'landlord' && b.use_saved) sig = await getLandlordSignature(req.user.id);
    if (!isPngDataUrl(sig)) return res.status(400).json({ error: b.use_saved ? 'Save your signature in Settings first, or draw it here.' : 'Draw the signature first.' });
    const updates = { updated_at: new Date() };
    if (b.who === 'landlord') Object.assign(updates, { landlord_signature: sig, landlord_signed_at: new Date() });
    else if (b.who === 'tenant') {
      Object.assign(updates, { tenant_signature: sig, tenant_signed_at: new Date() });
      if (b.name) updates.tenant_name = clip(b.name, 120);
      if (b.comments !== undefined) updates.tenant_comments = clip(b.comments, 2000) || null;
    } else return res.status(400).json({ error: 'Who is signing?' });
    const next = { ...insp, ...updates };
    updates.status = next.landlord_signed_at && next.tenant_signed_at ? 'signed' : (insp.status === 'draft' ? 'draft' : insp.status);
    const { data, error } = await supabase.from('inspections').update(updates).eq('id', insp.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the signature.' });
    res.json({ success: true, inspection: data });
  });

  // Send to the tenant's portal for review and signature (and email them).
  app.post('/api/inspections/:id/send', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const insp = await owned(req.user.id, req.params.id);
      if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
      if (!insp.tenant_id) return res.status(400).json({ error: 'Link this report to a tenant first.' });
      const { buf, name, lang, tenant } = await buildPdf(insp);
      const updates = { updated_at: new Date(), sent_at: new Date() };
      if (insp.status === 'draft') updates.status = 'awaiting_tenant';
      const { data } = await supabase.from('inspections').update(updates).eq('id', insp.id).select('*').single();
      if (tenant && tenant.email) {
        const fr = lang === 'fr';
        const title = insp.type === 'move_out' ? (fr ? 'Rapport d’inspection à la sortie' : 'Move-out inspection report') : (fr ? 'Rapport d’inspection à l’entrée' : 'Move-in inspection report');
        const html = mail.renderEmail({
          lang: fr ? 'fr' : 'en',
          eyebrow: fr ? 'Inspection du logement' : 'Home inspection',
          title,
          blocks: [
            mail.greeting(fr ? 'fr' : 'en', (tenant.name || '').split(' ')[0]),
            mail.p(fr ? `Voici le <strong>${title.toLowerCase()}</strong> de votre logement. Le PDF est joint.` : `Here is the <strong>${title.toLowerCase()}</strong> for your home. The PDF is attached.`),
            mail.callout(fr ? 'Vérifiez-le, puis signez-le dans votre portail locataire. Vous pouvez y ajouter vos commentaires si vous n’êtes pas d’accord avec un élément.' : 'Please review it, then sign it in your tenant portal. You can add comments there if you disagree with anything.'),
            mail.button(fr ? 'Ouvrir mon portail' : 'Open my portal', 'https://app.praedium.pro/tenant'),
          ],
          footer: fr ? 'Envoyé avec Praedium au nom de votre propriétaire.' : 'Sent with Praedium on behalf of your landlord.',
        });
        await sendEmail(tenant.email, title, html, [{ filename: name, content: buf }]);
      }
      res.json({ success: true, inspection: data, emailed: !!(tenant && tenant.email) });
    } catch (error) {
      console.error('Send inspection failed:', error);
      res.status(500).json({ error: 'Could not send the report.' });
    }
  });

  app.get('/api/inspections/:id/pdf', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const insp = await owned(req.user.id, req.params.id);
      if (!insp) return res.status(404).json({ error: 'Inspection not found.' });
      const { buf, name } = await buildPdf(insp, req.query.lang);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(buf);
    } catch (error) {
      console.error('Inspection PDF failed:', error);
      res.status(500).json({ error: 'Could not build the PDF.' });
    }
  });

  // ---------- Tenant portal ----------
  app.get('/api/tenant-portal/inspections', requireTenantAuth, async (req, res) => {
    const { data } = await supabase.from('inspections')
      .select('id, type, inspection_date, status, landlord_signed_at, tenant_signed_at, tenant_comments, sent_at')
      .eq('tenant_id', req.tenant.id).not('sent_at', 'is', null).order('inspection_date', { ascending: false });
    res.json({ success: true, inspections: data || [] });
  });

  async function tenantInspection(req) {
    const { data } = await supabase.from('inspections').select('*').eq('id', req.params.id).single();
    return data && String(data.tenant_id) === String(req.tenant.id) && data.sent_at ? data : null;
  }

  app.get('/api/tenant-portal/inspections/:id/pdf', requireTenantAuth, async (req, res) => {
    try {
      const insp = await tenantInspection(req);
      if (!insp) return res.status(404).json({ error: 'Report not found.' });
      const { buf, name } = await buildPdf(insp, req.query.lang || req.tenant.preferred_language);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
      res.send(buf);
    } catch (error) {
      res.status(500).json({ error: 'Could not build the PDF.' });
    }
  });

  app.post('/api/tenant-portal/inspections/:id/sign', requireTenantAuth, async (req, res) => {
    const insp = await tenantInspection(req);
    if (!insp) return res.status(404).json({ error: 'Report not found.' });
    if (insp.tenant_signed_at) return res.status(409).json({ error: 'You already signed this report.' });
    const sig = req.body && req.body.signature_png;
    if (!isPngDataUrl(sig)) return res.status(400).json({ error: 'Draw your signature first.' });
    const updates = {
      tenant_signature: sig,
      tenant_signed_at: new Date(),
      tenant_comments: clip(req.body.comments, 2000) || null,
      updated_at: new Date(),
    };
    updates.status = insp.landlord_signed_at ? 'signed' : 'awaiting_landlord';
    const { error } = await supabase.from('inspections').update(updates).eq('id', insp.id);
    if (error) return res.status(500).json({ error: 'Could not save your signature.' });
    try {
      const { data: owner } = await supabase.from('customers').select('email, preferred_language').eq('user_id', insp.user_id).single();
      if (owner && owner.email) {
        const fr = owner.preferred_language === 'fr';
        await sendEmail(owner.email,
          fr ? `Rapport d’inspection signé par ${req.tenant.name}` : `Inspection report signed by ${req.tenant.name}`,
          mail.renderEmail({
            lang: fr ? 'fr' : 'en',
            eyebrow: fr ? 'Inspection du logement' : 'Home inspection',
            title: fr ? 'Rapport signé par le locataire' : 'Report signed by the tenant',
            blocks: [
              mail.p(fr ? `<strong>${escapeHtml(req.tenant.name)}</strong> a signé le rapport d’inspection.` : `<strong>${escapeHtml(req.tenant.name)}</strong> signed the inspection report.`),
              updates.tenant_comments ? mail.callout(`<strong>${fr ? 'Commentaires du locataire' : 'Tenant’s comments'} :</strong> “${escapeHtml(updates.tenant_comments)}”`) : '',
              mail.button(fr ? 'Voir le rapport' : 'View the report', `https://app.praedium.pro/inspections/${insp.id}`),
            ],
          }));
      }
    } catch (e) { console.error('Inspection signed notice failed:', e.message); }
    res.json({ success: true });
  });
};
