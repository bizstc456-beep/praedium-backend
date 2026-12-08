// Move-in / move-out inspection report as a PDF (letter size).
// Pure: takes the inspection, the labels' language and already-downloaded
// photo buffers, and returns a Buffer -- so it can be tested without a
// database or storage.
const PDFDocument = require('pdfkit');

const INK = '#231c12';
const MUTED = '#70644c';
const RULE = '#d9ccb0';
const SOFT = '#f6efdf';
const COND_COLORS = { good: '#2f6b3a', fair: '#8a6a12', poor: '#a2521b', damaged: '#9b2c22', na: MUTED };

const clean = (s) => String(s == null ? '' : s).replace(/[  ]/g, ' ');

const T = {
  en: {
    move_in: 'Move-in inspection report',
    move_out: 'Move-out inspection report',
    subtitle: 'Condition of the dwelling, room by room',
    property: 'Property', unit: 'Unit', tenant: 'Tenant', landlord: 'Landlord', date: 'Inspection date',
    keys: 'Keys and access cards given', meters: 'Meter readings', notes: 'General notes',
    item: 'Item', condition: 'Condition', comments: 'Comments', atMoveIn: 'At move-in',
    conditions: { good: 'Good', fair: 'Fair', poor: 'Poor', damaged: 'Damaged', na: 'N/A', '': '—' },
    photos: 'Photos', signatures: 'Signatures', signedOn: 'Signed on', notSigned: 'Not signed yet',
    tenantComments: 'Tenant comments',
    footer: 'Both parties should keep a copy of this report. It describes the condition of the dwelling at the date shown and helps settle questions about damage at the end of the lease.',
    page: 'Page',
  },
  fr: {
    move_in: 'Rapport d’inspection à l’entrée',
    move_out: 'Rapport d’inspection à la sortie',
    subtitle: 'État du logement, pièce par pièce',
    property: 'Immeuble', unit: 'Logement', tenant: 'Locataire', landlord: 'Locateur', date: 'Date de l’inspection',
    keys: 'Clés et cartes d’accès remises', meters: 'Relevés des compteurs', notes: 'Notes générales',
    item: 'Élément', condition: 'État', comments: 'Commentaires', atMoveIn: 'À l’entrée',
    conditions: { good: 'Bon', fair: 'Passable', poor: 'Mauvais', damaged: 'Endommagé', na: 'S.O.', '': '—' },
    photos: 'Photos', signatures: 'Signatures', signedOn: 'Signé le', notSigned: 'Pas encore signé',
    tenantComments: 'Commentaires du locataire',
    footer: 'Chaque partie devrait conserver une copie de ce rapport. Il décrit l’état du logement à la date indiquée et aide à régler les questions de dommages à la fin du bail.',
    page: 'Page',
  },
};

function pngBuffer(dataUrl) {
  const s = String(dataUrl || '');
  return s.startsWith('data:image/png;base64,') ? Buffer.from(s.split(',')[1], 'base64') : null;
}

// d: { lang, type, inspection_date (formatted), property, unit, tenantName, landlordName,
//      keys, meters, general_notes, rooms, compare (map "room|item" -> condition),
//      landlordSignature, tenantSignature, landlordSignedAt, tenantSignedAt, tenantComments }
// photos: map path -> Buffer (JPEG or PNG only)
function buildInspectionPdf(d, photos = {}) {
  const t = T[d.lang === 'fr' ? 'fr' : 'en'];
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: 50, bottom: 50, left: 54, right: 54 },
    bufferPages: true,
    info: { Title: d.type === 'move_out' ? t.move_out : t.move_in, Author: d.landlordName || 'Praedium' },
  });
  const chunks = [];
  doc.on('data', (b) => chunks.push(b));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const ensure = (h) => { if (doc.y + h > bottom()) doc.addPage(); };
  const rule = () => {
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.6).strokeColor(RULE).stroke();
  };

  // Header
  doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text(clean(d.type === 'move_out' ? t.move_out : t.move_in), left, doc.y, { width });
  doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(clean(t.subtitle));
  doc.moveDown(0.6);
  rule();
  doc.moveDown(0.6);

  const facts = [
    [t.property, d.property],
    [t.unit, d.unit],
    [t.tenant, d.tenantName],
    [t.landlord, d.landlordName],
    [t.date, d.inspection_date],
  ].filter(([, v]) => v);
  const colW = width / 2 - 8;
  for (let i = 0; i < facts.length; i += 2) {
    const rowY = doc.y;
    let rowEnd = rowY;
    facts.slice(i, i + 2).forEach(([k, v], j) => {
      const x = left + j * (colW + 16);
      doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(clean(k).toUpperCase(), x, rowY, { width: colW, characterSpacing: 0.4 });
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(clean(v), x, doc.y + 1, { width: colW });
      rowEnd = Math.max(rowEnd, doc.y);
    });
    doc.x = left;
    doc.y = rowEnd + 6;
  }
  doc.moveDown(0.8);

  const extras = [[t.keys, d.keys], [t.meters, d.meters], [t.notes, d.general_notes]].filter(([, v]) => v);
  extras.forEach(([k, v]) => {
    ensure(40);
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(clean(k), left, doc.y, { width });
    doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(clean(v), { width, lineGap: 1 });
    doc.moveDown(0.5);
  });

  // Rooms
  const showCompare = d.type === 'move_out' && d.compare && Object.keys(d.compare).length > 0;
  const cols = showCompare
    ? [['item', 0.3], ['atMoveIn', 0.15], ['condition', 0.15], ['comments', 0.4]]
    : [['item', 0.34], ['condition', 0.16], ['comments', 0.5]];
  const colX = [];
  cols.reduce((x, [, f]) => { colX.push(x); return x + f * width; }, left);

  (d.rooms || []).forEach((room) => {
    ensure(60);
    doc.moveDown(0.4);
    doc.rect(left, doc.y, width, 20).fill(SOFT);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(clean(room.name), left + 8, doc.y + 5, { width: width - 16 });
    doc.y += 6;
    doc.x = left;
    // column headings
    const hy = doc.y;
    cols.forEach(([key], i) => {
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(clean(t[key]).toUpperCase(), colX[i] + 2, hy, { width: cols[i][1] * width - 6, characterSpacing: 0.3 });
    });
    doc.y = hy + 12;

    (room.items || []).forEach((item) => {
      const cells = showCompare
        ? [item.label, t.conditions[d.compare[`${room.name}|${item.label}`] || ''], t.conditions[item.condition || ''], item.notes]
        : [item.label, t.conditions[item.condition || ''], item.notes];
      doc.font('Helvetica').fontSize(9.5);
      const h = Math.max(...cells.map((c, i) => doc.heightOfString(clean(c || ''), { width: cols[i][1] * width - 6 }))) + 6;
      ensure(h + 2);
      const y = doc.y;
      cells.forEach((c, i) => {
        const key = cols[i][0];
        const isCond = key === 'condition' || key === 'atMoveIn';
        const raw = key === 'condition' ? item.condition : (key === 'atMoveIn' ? d.compare[`${room.name}|${item.label}`] : null);
        doc.font(isCond || key === 'item' ? 'Helvetica-Bold' : 'Helvetica').fontSize(9.5)
          .fillColor(isCond ? (COND_COLORS[raw] || MUTED) : INK)
          .text(clean(c || ''), colX[i] + 2, y + 3, { width: cols[i][1] * width - 6, lineGap: 0.5 });
      });
      doc.y = y + h;
      doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.3).strokeColor(RULE).stroke();
      doc.x = left;
    });

    // Photos for this room, three per row
    const roomPhotos = [];
    (room.items || []).forEach((item) => (item.photos || []).forEach((p) => {
      if (photos[p]) roomPhotos.push({ buf: photos[p], label: item.label });
    }));
    if (roomPhotos.length) {
      doc.moveDown(0.4);
      ensure(30 + ((width - 16) / 3) * 0.75 + 18);
      doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(clean(`${t.photos} · ${room.name}`).toUpperCase(), left, doc.y, { characterSpacing: 0.3 });
      doc.moveDown(0.3);
      const gap = 8;
      const w = (width - gap * 2) / 3;
      const h = w * 0.75;
      for (let i = 0; i < roomPhotos.length; i += 3) {
        ensure(h + 18);
        const y = doc.y;
        roomPhotos.slice(i, i + 3).forEach((ph, j) => {
          const x = left + j * (w + gap);
          try {
            doc.image(ph.buf, x, y, { fit: [w, h], align: 'center', valign: 'center' });
          } catch (_) {
            doc.rect(x, y, w, h).strokeColor(RULE).stroke();
          }
          doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(clean(ph.label), x, y + h + 2, { width: w, height: 10, ellipsis: true });
        });
        doc.y = y + h + 16;
        doc.x = left;
      }
    }
  });

  // Tenant comments
  if (d.tenantComments) {
    ensure(50);
    doc.moveDown(0.6);
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(clean(t.tenantComments), left, doc.y, { width });
    doc.font('Helvetica').fontSize(9.5).text(clean(d.tenantComments), { width, lineGap: 1 });
  }

  // Signatures
  ensure(130);
  doc.moveDown(1);
  doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(clean(t.signatures), left, doc.y, { width });
  doc.moveDown(0.4);
  const sy = doc.y;
  const sw = width / 2 - 12;
  [[t.landlord, d.landlordName, d.landlordSignature, d.landlordSignedAt], [t.tenant, d.tenantName, d.tenantSignature, d.tenantSignedAt]]
    .forEach(([role, name, sig, at], i) => {
      const x = left + i * (sw + 24);
      const png = pngBuffer(sig);
      if (png) {
        try { doc.image(png, x, sy, { fit: [sw * 0.7, 52] }); } catch (_) { /* unreadable signature image */ }
      }
      doc.moveTo(x, sy + 58).lineTo(x + sw, sy + 58).lineWidth(0.6).strokeColor(INK).stroke();
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(clean(`${role}${name ? ` · ${name}` : ''}`), x, sy + 63, { width: sw });
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(clean(at ? `${t.signedOn} ${at}` : t.notSigned), x, doc.y + 1, { width: sw });
    });
  doc.y = sy + 100;
  doc.x = left;
  ensure(30);
  doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(clean(t.footer), left, doc.y, { width, lineGap: 1 });

  // Page numbers
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const oldBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`${t.page} ${i + 1} / ${range.count}`, left, doc.page.height - 32, { width, align: 'right', lineBreak: false });
    doc.page.margins.bottom = oldBottom;
  }

  doc.end();
  return done;
}

const CONDITIONS = ['good', 'fair', 'poor', 'damaged', 'na'];

// Sanitizes the rooms structure sent by the browser.
function cleanRooms(rooms) {
  if (!Array.isArray(rooms)) return [];
  const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  return rooms.slice(0, 40).map((r) => ({
    id: s(r && r.id, 40) || Math.random().toString(36).slice(2, 10),
    name: s(r && r.name, 80) || '—',
    items: (Array.isArray(r && r.items) ? r.items : []).slice(0, 60).map((it) => ({
      id: s(it && it.id, 40) || Math.random().toString(36).slice(2, 10),
      label: s(it && it.label, 100) || '—',
      condition: CONDITIONS.includes(it && it.condition) ? it.condition : '',
      notes: s(it && it.notes, 1000),
      photos: (Array.isArray(it && it.photos) ? it.photos : []).filter((p) => typeof p === 'string').slice(0, 12),
    })),
  }));
}

// For a move-out report: the move-in condition of each "room|item".
function compareMap(moveInRooms) {
  const map = {};
  (moveInRooms || []).forEach((r) => (r.items || []).forEach((it) => {
    if (it.condition) map[`${r.name}|${it.label}`] = it.condition;
  }));
  return map;
}

module.exports = { buildInspectionPdf, cleanRooms, compareMap, CONDITIONS };
