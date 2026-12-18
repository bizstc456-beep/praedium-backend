// Vacancy listings and rental applications.
//
// A landlord publishes a listing for a vacant unit (public page, no login
// needed to view it) and receives online applications. Applications only ask
// what a Quebec landlord may lawfully ask (CAI / CDPDJ landlord guide): no
// SIN, date of birth, bank details, employer, salary or pay stubs, nothing
// about children, origin, health or similar. Ability to pay is checked with
// references (current landlord) and, in person, last year's rent receipts.
// No credit check here.
const mail = require('../lib/emailLayout');
const crypto = require('crypto');

const STATUSES = ['draft', 'published', 'closed'];
const APP_STATUSES = ['new', 'shortlisted', 'declined', 'approved'];
const INCLUDED = ['heating', 'hot_water', 'electricity', 'appliances', 'washer_dryer_hookups', 'washer_dryer', 'parking', 'internet', 'furnished', 'storage', 'air_conditioning'];
const MAX_PHOTOS = 15;

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const newSlug = () => {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(10), (b) => a[b % a.length]).join('');
};

module.exports = function registerListings(app, ctx) {
  const {
    supabase, requireAuth, requireActiveBilling, uploadImage, rateLimit, sendEmail, escapeHtml,
    getLandlordDisplayName, DOCUMENTS_BUCKET,
  } = ctx;

  async function ownedProperty(userId, propertyId) {
    const { data } = await supabase.from('properties').select('id, user_id, address, city, postal_code').eq('id', propertyId).single();
    return data && data.user_id === userId ? data : null;
  }

  async function ownedListing(userId, id) {
    const { data } = await supabase.from('listings').select('*').eq('id', id).single();
    return data && data.user_id === userId ? data : null;
  }

  async function signPhotos(paths) {
    if (!paths || !paths.length) return [];
    const { data } = await supabase.storage.from(DOCUMENTS_BUCKET).createSignedUrls(paths, 3600);
    return (data || []).map((d, i) => ({ path: paths[i], url: d.signedUrl || null })).filter((p) => p.url);
  }

  function cleanListing(body) {
    const b = body || {};
    const out = {};
    if (b.title !== undefined) out.title = clip(b.title, 120);
    if (b.description !== undefined) out.description = clip(b.description, 5000);
    if (b.unit_label !== undefined) out.unit_label = clip(b.unit_label, 40) || null;
    if (b.rent !== undefined) {
      const r = Math.round(Number(b.rent));
      out.rent = Number.isFinite(r) && r > 0 ? r : null;
    }
    if (b.available_date !== undefined) out.available_date = isDate(b.available_date) ? b.available_date : null;
    if (b.rooms !== undefined) out.rooms = clip(b.rooms, 10) || null;
    if (b.bedrooms !== undefined) out.bedrooms = b.bedrooms !== null && b.bedrooms !== '' && Number.isFinite(Number(b.bedrooms)) ? Math.max(0, Math.min(20, Math.round(Number(b.bedrooms)))) : null;
    if (b.bathrooms !== undefined) out.bathrooms = b.bathrooms !== null && b.bathrooms !== '' && Number.isFinite(Number(b.bathrooms)) ? Math.max(0, Math.min(10, Number(b.bathrooms))) : null;
    if (b.size_sqft !== undefined) out.size_sqft = b.size_sqft !== null && b.size_sqft !== '' && Number.isFinite(Number(b.size_sqft)) ? Math.max(0, Math.round(Number(b.size_sqft))) : null;
    if (b.included !== undefined) out.included = Array.isArray(b.included) ? b.included.filter((x) => INCLUDED.includes(x)) : [];
    if (b.pets !== undefined) out.pets = ['yes', 'no', 'discuss'].includes(b.pets) ? b.pets : 'discuss';
    if (b.smoking_allowed !== undefined) out.smoking_allowed = !!b.smoking_allowed;
    if (b.lease_term !== undefined) out.lease_term = clip(b.lease_term, 60) || null;
    if (b.show_street !== undefined) out.show_street = !!b.show_street;
    if (b.contact_phone !== undefined) out.contact_phone = clip(b.contact_phone, 40) || null;
    return out;
  }

  // ---------- Landlord: listings ----------
  app.get('/api/listings', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const { data: listings, error } = await supabase
        .from('listings').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false });
      if (error) return res.status(500).json({ error: 'Could not load your listings. The database update for listings may not be applied yet.' });
      const ids = (listings || []).map((l) => l.id);
      const counts = {};
      if (ids.length) {
        const { data: apps } = await supabase.from('applications').select('listing_id, status').in('listing_id', ids);
        (apps || []).forEach((a) => {
          counts[a.listing_id] = counts[a.listing_id] || { total: 0, new: 0 };
          counts[a.listing_id].total += 1;
          if (a.status === 'new') counts[a.listing_id].new += 1;
        });
      }
      const out = [];
      for (const l of listings || []) {
        const photos = await signPhotos((l.photos || []).slice(0, 1));
        out.push({ ...l, cover_url: photos[0] ? photos[0].url : null, applications: counts[l.id] || { total: 0, new: 0 } });
      }
      res.json({ success: true, listings: out });
    } catch (error) {
      console.error('Listings load failed:', error);
      res.status(500).json({ error: 'Could not load your listings.' });
    }
  });

  app.get('/api/listings/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const l = await ownedListing(req.user.id, req.params.id);
    if (!l) return res.status(404).json({ error: 'Listing not found.' });
    const { data: property } = await supabase.from('properties').select('address, city, postal_code').eq('id', l.property_id).single();
    res.json({ success: true, listing: { ...l, property, photo_urls: await signPhotos(l.photos || []) } });
  });

  app.post('/api/listings', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const property = await ownedProperty(req.user.id, req.body && req.body.property_id);
      if (!property) return res.status(404).json({ error: 'Choose one of your properties.' });
      const row = {
        ...cleanListing(req.body),
        user_id: req.user.id,
        property_id: property.id,
        status: 'draft',
        slug: newSlug(),
        photos: [],
      };
      if (!row.title) row.title = [row.unit_label, property.address].filter(Boolean).join(' · ').slice(0, 120);
      const { data, error } = await supabase.from('listings').insert([row]).select('*').single();
      if (error) {
        console.error('Create listing failed:', error.message);
        return res.status(500).json({ error: 'Could not create the listing. The database update for listings may not be applied yet.' });
      }
      res.json({ success: true, listing: data });
    } catch (error) {
      res.status(500).json({ error: 'Could not create the listing.' });
    }
  });

  app.put('/api/listings/:id', requireAuth, requireActiveBilling, async (req, res) => {
    try {
      const l = await ownedListing(req.user.id, req.params.id);
      if (!l) return res.status(404).json({ error: 'Listing not found.' });
      const updates = { ...cleanListing(req.body), updated_at: new Date() };
      if (req.body && req.body.status !== undefined) {
        if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Unknown status.' });
        const next = { ...l, ...updates };
        if (req.body.status === 'published' && (!next.rent || !next.title)) {
          return res.status(400).json({ error: 'Add a title and the monthly rent before publishing.' });
        }
        updates.status = req.body.status;
        if (req.body.status === 'published' && !l.published_at) updates.published_at = new Date();
      }
      const { data, error } = await supabase.from('listings').update(updates).eq('id', l.id).select('*').single();
      if (error) return res.status(500).json({ error: 'Could not save the listing.' });
      res.json({ success: true, listing: data });
    } catch (error) {
      res.status(500).json({ error: 'Could not save the listing.' });
    }
  });

  app.delete('/api/listings/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const l = await ownedListing(req.user.id, req.params.id);
    if (!l) return res.status(404).json({ error: 'Listing not found.' });
    if ((l.photos || []).length) await supabase.storage.from(DOCUMENTS_BUCKET).remove(l.photos);
    await supabase.from('applications').delete().eq('listing_id', l.id);
    await supabase.from('listings').delete().eq('id', l.id);
    res.json({ success: true });
  });

  app.post('/api/listings/:id/photos', requireAuth, requireActiveBilling, uploadImage.single('file'), async (req, res) => {
    try {
      const l = await ownedListing(req.user.id, req.params.id);
      if (!l) return res.status(404).json({ error: 'Listing not found.' });
      if (!req.file) return res.status(400).json({ error: 'No photo received.' });
      const photos = l.photos || [];
      if (photos.length >= MAX_PHOTOS) return res.status(400).json({ error: `Up to ${MAX_PHOTOS} photos per listing.` });
      const ext = (req.file.mimetype.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, '').slice(0, 5);
      const path = `${req.user.id}/listings/${l.id}/${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`;
      const { error: upErr } = await supabase.storage.from(DOCUMENTS_BUCKET).upload(path, req.file.buffer, { contentType: req.file.mimetype });
      if (upErr) return res.status(500).json({ error: 'Could not upload the photo.' });
      const { data } = await supabase.from('listings').update({ photos: [...photos, path], updated_at: new Date() }).eq('id', l.id).select('*').single();
      res.json({ success: true, listing: data, photo_urls: await signPhotos(data.photos || []) });
    } catch (error) {
      console.error('Listing photo failed:', error);
      res.status(500).json({ error: 'Could not upload the photo.' });
    }
  });

  // Remove a photo, or reorder: body { remove: path } or { order: [paths] }
  app.patch('/api/listings/:id/photos', requireAuth, requireActiveBilling, async (req, res) => {
    const l = await ownedListing(req.user.id, req.params.id);
    if (!l) return res.status(404).json({ error: 'Listing not found.' });
    let photos = l.photos || [];
    if (req.body && req.body.remove && photos.includes(req.body.remove)) {
      await supabase.storage.from(DOCUMENTS_BUCKET).remove([req.body.remove]);
      photos = photos.filter((p) => p !== req.body.remove);
    }
    if (req.body && Array.isArray(req.body.order)) {
      const set = new Set(photos);
      const ordered = req.body.order.filter((p) => set.has(p));
      photos = [...ordered, ...photos.filter((p) => !ordered.includes(p))];
    }
    const { data } = await supabase.from('listings').update({ photos, updated_at: new Date() }).eq('id', l.id).select('*').single();
    res.json({ success: true, listing: data, photo_urls: await signPhotos(data.photos || []) });
  });

  // ---------- Landlord: applications ----------
  app.get('/api/applications', requireAuth, requireActiveBilling, async (req, res) => {
    let q = supabase.from('applications').select('*').eq('user_id', req.user.id).order('created_at', { ascending: false }).limit(200);
    if (req.query.listing_id) q = q.eq('listing_id', req.query.listing_id);
    const { data, error } = await q;
    if (error) return res.status(500).json({ error: 'Could not load applications.' });
    res.json({ success: true, applications: data || [] });
  });

  app.put('/api/applications/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const { data: a } = await supabase.from('applications').select('*').eq('id', req.params.id).single();
    if (!a || a.user_id !== req.user.id) return res.status(404).json({ error: 'Application not found.' });
    const updates = {};
    if (req.body && req.body.status !== undefined) {
      if (!APP_STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Unknown status.' });
      updates.status = req.body.status;
    }
    if (req.body && req.body.landlord_notes !== undefined) updates.landlord_notes = clip(req.body.landlord_notes, 2000) || null;
    const { data, error } = await supabase.from('applications').update(updates).eq('id', a.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not update the application.' });
    res.json({ success: true, application: data });
  });

  app.delete('/api/applications/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const { data: a } = await supabase.from('applications').select('id, user_id').eq('id', req.params.id).single();
    if (!a || a.user_id !== req.user.id) return res.status(404).json({ error: 'Application not found.' });
    await supabase.from('applications').delete().eq('id', a.id);
    res.json({ success: true });
  });

  // ---------- Public: listing page and application form ----------
  const publicLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
  const applyLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, max: 6, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many applications from this connection. Try again later.' },
  });

  async function publicListing(slug) {
    const { data: l } = await supabase.from('listings').select('*').eq('slug', String(slug || '')).single();
    if (!l || l.status === 'draft') return null;
    return l;
  }

  app.get('/api/public/listings/:slug', publicLimiter, async (req, res) => {
    try {
      const l = await publicListing(req.params.slug);
      if (!l) return res.status(404).json({ error: 'This listing doesn’t exist.' });
      const { data: p } = await supabase.from('properties').select('address, city, postal_code').eq('id', l.property_id).single();
      const landlord = await getLandlordDisplayName(l.user_id);
      res.json({
        success: true,
        listing: {
          slug: l.slug,
          status: l.status,
          title: l.title,
          description: l.description,
          unit_label: l.unit_label,
          rent: l.rent,
          available_date: l.available_date,
          rooms: l.rooms,
          bedrooms: l.bedrooms,
          bathrooms: l.bathrooms,
          size_sqft: l.size_sqft,
          included: l.included || [],
          pets: l.pets,
          smoking_allowed: l.smoking_allowed,
          lease_term: l.lease_term,
          location: {
            street: l.show_street && p ? p.address : null,
            city: p ? p.city : null,
            postal_prefix: p && p.postal_code ? String(p.postal_code).slice(0, 3).toUpperCase() : null,
          },
          landlord_name: landlord,
          photos: l.status === 'published' ? (await signPhotos(l.photos || [])).map((x) => x.url) : [],
        },
      });
    } catch (error) {
      res.status(500).json({ error: 'Could not load this listing.' });
    }
  });

  app.post('/api/public/listings/:slug/apply', applyLimiter, async (req, res) => {
    try {
      const l = await publicListing(req.params.slug);
      if (!l) return res.status(404).json({ error: 'This listing doesn’t exist.' });
      if (l.status !== 'published') return res.status(409).json({ error: 'This unit is no longer available.' });
      const b = req.body || {};
      if (b.website) return res.json({ success: true }); // bots fill the hidden field
      const fullName = clip(b.full_name, 120);
      const email = clip(b.email, 200).toLowerCase();
      const phone = clip(b.phone, 40);
      if (!fullName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.replace(/\D/g, '').length < 10) {
        return res.status(400).json({ error: 'Enter your name, a valid email and a phone number.' });
      }
      if (!b.consent) return res.status(400).json({ error: 'Please accept that the landlord may contact the references you gave.' });
      const lang = b.lang === 'fr' ? 'fr' : 'en';
      const details = {
        current_address: clip(b.current_address, 300),
        move_in_date: isDate(b.move_in_date) ? b.move_in_date : null,
        occupants: Number.isFinite(Number(b.occupants)) && b.occupants !== '' ? Math.max(1, Math.min(20, Math.round(Number(b.occupants)))) : null,
        pets: clip(b.pets, 200),
        smoker: b.smoker === 'yes' ? 'yes' : (b.smoker === 'no' ? 'no' : null),
        current_landlord_name: clip(b.current_landlord_name, 120),
        current_landlord_phone: clip(b.current_landlord_phone, 40),
        years_at_current: clip(b.years_at_current, 40),
        // Extra references (the form adds them one line at a time). The
        // first one is also kept in reference_name/phone for older views.
        references: (Array.isArray(b.references) ? b.references : [])
          .slice(0, 5)
          .map((r) => ({ name: clip(r && r.name, 120), phone: clip(r && r.phone, 40) }))
          .filter((r) => r.name || r.phone),
        reference_name: '',
        reference_phone: '',
        message: clip(b.message, 2000),
      };
      if (!details.references.length && (b.reference_name || b.reference_phone)) {
        details.references = [{ name: clip(b.reference_name, 120), phone: clip(b.reference_phone, 40) }];
      }
      if (details.references.length) {
        details.reference_name = details.references[0].name;
        details.reference_phone = details.references[0].phone;
      }
      const { data: dup } = await supabase.from('applications').select('id').eq('listing_id', l.id).eq('email', email).limit(1);
      if (dup && dup.length) return res.status(409).json({ error: 'You already applied for this unit. The landlord will contact you.' });

      const { data: appRow, error } = await supabase.from('applications').insert([{
        listing_id: l.id, user_id: l.user_id, status: 'new', full_name: fullName, email, phone, lang, details, consent_at: new Date(),
      }]).select('*').single();
      if (error) {
        console.error('Application insert failed:', error.message);
        return res.status(500).json({ error: 'Your application could not be sent. Try again in a moment.' });
      }

      // Confirmation to the applicant, notice to the landlord. Best effort.
      try {
        const subject = lang === 'fr' ? `Demande reçue : ${l.title}` : `Application received: ${l.title}`;
        const html = mail.renderEmail({
          lang: lang === 'fr' ? 'fr' : 'en',
          eyebrow: lang === 'fr' ? 'Demande envoyée' : 'Application sent',
          title: lang === 'fr' ? 'Votre demande a été envoyée' : 'Your application was sent',
          blocks: [
            mail.greeting(lang === 'fr' ? 'fr' : 'en', fullName.split(' ')[0]),
            mail.p(lang === 'fr' ? `Votre demande pour <strong>${escapeHtml(l.title)}</strong> a bien été transmise au propriétaire. Il communiquera avec vous s’il souhaite poursuivre.` : `Your application for <strong>${escapeHtml(l.title)}</strong> was sent to the landlord. They’ll contact you if they’d like to go further.`),
            mail.note(lang === 'fr' ? 'Vos renseignements sont transmis uniquement à ce propriétaire pour évaluer votre demande.' : 'Your information is shared only with this landlord to review your application.'),
          ],
          footer: lang === 'fr' ? 'Envoyé avec Praedium au nom du propriétaire.' : 'Sent with Praedium on behalf of the landlord.',
        });
        await sendEmail(email, subject, html);
      } catch (e) { console.error('Applicant confirmation failed:', e.message); }
      try {
        const { data: owner } = await supabase.from('customers').select('email, name, preferred_language').eq('user_id', l.user_id).single();
        if (owner && owner.email) {
          const fr = owner.preferred_language === 'fr';
          const subject = fr ? `Nouvelle demande de location : ${fullName}` : `New rental application: ${fullName}`;
          const html = mail.renderEmail({
            lang: fr ? 'fr' : 'en',
            eyebrow: fr ? 'Nouvelle demande' : 'New application',
            title: fr ? `${fullName} veut louer votre logement` : `${fullName} wants to rent your place`,
            blocks: [
              mail.p(fr ? `<strong>${escapeHtml(fullName)}</strong> a fait une demande pour <strong>${escapeHtml(l.title)}</strong>.` : `<strong>${escapeHtml(fullName)}</strong> applied for <strong>${escapeHtml(l.title)}</strong>.`),
              mail.button(fr ? 'Voir la demande' : 'View the application', `https://app.praedium.pro/listings?listing=${l.id}`),
            ],
          });
          await sendEmail(owner.email, subject, html);
        }
      } catch (e) { console.error('Landlord application notice failed:', e.message); }

      res.json({ success: true, id: appRow.id });
    } catch (error) {
      console.error('Apply failed:', error);
      res.status(500).json({ error: 'Your application could not be sent.' });
    }
  });

  // Personal information is kept only as long as needed (Quebec Law 25):
  // declined applications are deleted after 6 months, all others after 12.
  async function purgeOldApplications() {
    try {
      const sixMonths = new Date(Date.now() - 182 * 86400000).toISOString();
      const year = new Date(Date.now() - 365 * 86400000).toISOString();
      await supabase.from('applications').delete().eq('status', 'declined').lt('created_at', sixMonths);
      await supabase.from('applications').delete().lt('created_at', year);
    } catch (e) {
      console.error('Application purge failed:', e.message);
    }
  }
  if (process.env.NODE_ENV !== 'test') ctx.cron.schedule('50 4 * * *', purgeOldApplications);
};
