// Mileage log for rental-property trips.
//
// The CRA doesn't allow a flat per-km deduction for rental income: you deduct
// the business-use share of your actual vehicle costs (gas, insurance,
// repairs, interest, CCA...). That share is the km driven for the rentals
// divided by all km driven in the year, which is what this log gives you.
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
const PURPOSES = ['rent_collection', 'repairs', 'inspection', 'showing', 'supplies', 'meeting', 'other'];

function tripKm(t) {
  const km = Number(t.km) || 0;
  return t.round_trip ? km * 2 : km;
}

function yearSummary(trips, totalKm) {
  const rentalKm = Math.round(trips.reduce((s, t) => s + tripKm(t), 0) * 10) / 10;
  const total = Number(totalKm) || 0;
  const pct = total > 0 ? Math.min(100, Math.round((rentalKm / total) * 1000) / 10) : null;
  return { trips: trips.length, rental_km: rentalKm, total_km: total || null, business_pct: pct };
}

function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function register(app, ctx) {
  const { supabase, requireAuth, requireActiveBilling } = ctx;

  function cleanTrip(b) {
    const out = {};
    if (b.trip_date !== undefined) out.trip_date = isDate(b.trip_date) ? b.trip_date : null;
    if (b.property_id !== undefined) out.property_id = b.property_id || null;
    if (b.purpose !== undefined) out.purpose = PURPOSES.includes(b.purpose) ? b.purpose : 'other';
    if (b.km !== undefined) {
      const km = Math.round(Number(b.km) * 10) / 10;
      out.km = Number.isFinite(km) && km > 0 && km < 5000 ? km : null;
    }
    if (b.round_trip !== undefined) out.round_trip = !!b.round_trip;
    if (b.from_place !== undefined) out.from_place = clip(b.from_place, 200) || null;
    if (b.to_place !== undefined) out.to_place = clip(b.to_place, 200) || null;
    if (b.notes !== undefined) out.notes = clip(b.notes, 500) || null;
    return out;
  }

  async function checkProperty(userId, propertyId) {
    if (!propertyId) return true;
    const { data } = await supabase.from('properties').select('user_id').eq('id', propertyId).single();
    return !!(data && data.user_id === userId);
  }

  app.get('/api/mileage', requireAuth, requireActiveBilling, async (req, res) => {
    const year = Number(req.query.year) || new Date().getFullYear();
    const [{ data: trips, error }, { data: yr }] = await Promise.all([
      supabase.from('mileage_trips').select('*').eq('user_id', req.user.id)
        .gte('trip_date', `${year}-01-01`).lte('trip_date', `${year}-12-31`).order('trip_date', { ascending: false }),
      supabase.from('mileage_years').select('*').eq('user_id', req.user.id).eq('year', year).single(),
    ]);
    if (error) return res.status(500).json({ error: 'Could not load your trips. The database update for the mileage log may not be applied yet.' });
    res.json({ success: true, year, trips: trips || [], year_info: yr || null, summary: yearSummary(trips || [], yr && yr.total_km) });
  });

  app.post('/api/mileage', requireAuth, requireActiveBilling, async (req, res) => {
    const row = cleanTrip(req.body || {});
    if (!row.trip_date || !row.km) return res.status(400).json({ error: 'Enter the date and the distance in km.' });
    if (!(await checkProperty(req.user.id, row.property_id))) return res.status(404).json({ error: 'Property not found.' });
    const { data, error } = await supabase.from('mileage_trips').insert([{ ...row, user_id: req.user.id }]).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the trip.' });
    res.json({ success: true, trip: data });
  });

  app.put('/api/mileage/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const { data: t } = await supabase.from('mileage_trips').select('id, user_id').eq('id', req.params.id).single();
    if (!t || t.user_id !== req.user.id) return res.status(404).json({ error: 'Trip not found.' });
    const updates = cleanTrip(req.body || {});
    if ('km' in updates && !updates.km) return res.status(400).json({ error: 'Enter the distance in km.' });
    if ('trip_date' in updates && !updates.trip_date) return res.status(400).json({ error: 'Enter the date.' });
    if (!(await checkProperty(req.user.id, updates.property_id))) return res.status(404).json({ error: 'Property not found.' });
    const { data, error } = await supabase.from('mileage_trips').update(updates).eq('id', t.id).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save the trip.' });
    res.json({ success: true, trip: data });
  });

  app.delete('/api/mileage/:id', requireAuth, requireActiveBilling, async (req, res) => {
    const { data: t } = await supabase.from('mileage_trips').select('id, user_id').eq('id', req.params.id).single();
    if (!t || t.user_id !== req.user.id) return res.status(404).json({ error: 'Trip not found.' });
    await supabase.from('mileage_trips').delete().eq('id', t.id);
    res.json({ success: true });
  });

  // Total km driven in the year (odometer), for the business-use percentage.
  app.put('/api/mileage/year/:year', requireAuth, requireActiveBilling, async (req, res) => {
    const year = Number(req.params.year);
    if (!(year >= 2000 && year <= 2100)) return res.status(400).json({ error: 'Invalid year.' });
    const b = req.body || {};
    const row = { user_id: req.user.id, year, updated_at: new Date() };
    if (b.total_km !== undefined) {
      const v = Math.round(Number(b.total_km));
      row.total_km = Number.isFinite(v) && v > 0 ? v : null;
    }
    if (b.odometer_start !== undefined) row.odometer_start = Number.isFinite(Number(b.odometer_start)) && b.odometer_start !== '' ? Math.round(Number(b.odometer_start)) : null;
    if (b.odometer_end !== undefined) row.odometer_end = Number.isFinite(Number(b.odometer_end)) && b.odometer_end !== '' ? Math.round(Number(b.odometer_end)) : null;
    if (!row.total_km && row.odometer_start != null && row.odometer_end != null && row.odometer_end > row.odometer_start) {
      row.total_km = row.odometer_end - row.odometer_start;
    }
    const { data, error } = await supabase.from('mileage_years').upsert(row, { onConflict: 'user_id,year' }).select('*').single();
    if (error) return res.status(500).json({ error: 'Could not save.' });
    res.json({ success: true, year_info: data });
  });

  app.get('/api/mileage/export.csv', requireAuth, requireActiveBilling, async (req, res) => {
    const year = Number(req.query.year) || new Date().getFullYear();
    const fr = req.query.lang === 'fr';
    const [{ data: trips }, { data: props }, { data: yr }] = await Promise.all([
      supabase.from('mileage_trips').select('*').eq('user_id', req.user.id)
        .gte('trip_date', `${year}-01-01`).lte('trip_date', `${year}-12-31`).order('trip_date', { ascending: true }),
      supabase.from('properties').select('id, address').eq('user_id', req.user.id),
      supabase.from('mileage_years').select('*').eq('user_id', req.user.id).eq('year', year).single(),
    ]);
    const addr = Object.fromEntries((props || []).map((p) => [p.id, p.address]));
    const P = fr
      ? { rent_collection: 'Perception du loyer', repairs: 'Réparations / entretien', inspection: 'Inspection', showing: 'Visite du logement', supplies: 'Achat de matériel', meeting: 'Rencontre', other: 'Autre' }
      : { rent_collection: 'Rent collection', repairs: 'Repairs / maintenance', inspection: 'Inspection', showing: 'Unit showing', supplies: 'Buying supplies', meeting: 'Meeting', other: 'Other' };
    const head = fr
      ? ['Date', 'Immeuble', 'Motif', 'Départ', 'Destination', 'Km (aller)', 'Aller-retour', 'Km total', 'Notes']
      : ['Date', 'Property', 'Purpose', 'From', 'To', 'Km (one way)', 'Round trip', 'Total km', 'Notes'];
    const lines = [head.map(csvCell).join(',')];
    (trips || []).forEach((t) => lines.push([
      t.trip_date, addr[t.property_id] || '', P[t.purpose] || t.purpose, t.from_place, t.to_place,
      t.km, t.round_trip ? (fr ? 'Oui' : 'Yes') : (fr ? 'Non' : 'No'), tripKm(t), t.notes,
    ].map(csvCell).join(',')));
    const s = yearSummary(trips || [], yr && yr.total_km);
    lines.push('');
    lines.push([fr ? 'Km pour les immeubles locatifs' : 'Km for rental properties', s.rental_km].map(csvCell).join(','));
    if (s.total_km) lines.push([fr ? 'Km totaux de l’année' : 'Total km driven in the year', s.total_km].map(csvCell).join(','));
    if (s.business_pct != null) lines.push([fr ? 'Pourcentage d’utilisation pour la location' : 'Rental-use percentage', `${s.business_pct}%`].map(csvCell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fr ? 'registre-kilometrage' : 'mileage-log'}-${year}.csv"`);
    res.send('﻿' + lines.join('\r\n'));
  });
}

module.exports = register;
module.exports.yearSummary = yearSummary;
module.exports.tripKm = tripKm;
