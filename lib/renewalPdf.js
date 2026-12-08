// The lease-modification notice as a real one-page PDF (letter size), so it
// looks the same whatever browser prints it, can be attached to emails, and
// can carry the landlord's and tenant's saved signatures.
const PDFDocument = require('pdfkit');
const { noticeContent, isPngDataUrl } = require('./renewalNotice');

const INK = '#231c12';
const MUTED = '#70644c';
const RULE = '#d9ccb0';

// PDFKit's built-in fonts use the WinAnsi character set: it has é, à, ç,
// « », ’ and —, but not the narrow no-break space Intl puts in French
// amounts ("1 250,00 $").
const clean = (s) => String(s == null ? '' : s).replace(/[  ]/g, ' ');

function pngBuffer(dataUrl) {
  return isPngDataUrl(dataUrl) ? Buffer.from(String(dataUrl).split(',')[1], 'base64') : null;
}

// opts: { landlordSignature, tenantSignature, tenantAnswer, tenantSignedAt }
function buildRenewalNoticePdf(lang, d, opts = {}) {
  const c = noticeContent(lang, d);
  const doc = new PDFDocument({
    size: 'LETTER',
    margins: { top: 54, bottom: 40, left: 64, right: 64 },
    info: { Title: c.title, Author: d.landlordName || 'Praedium' },
  });
  const chunks = [];
  doc.on('data', (b) => chunks.push(b));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const body = 10.5;

  // A paragraph with bold pieces: PDFKit flows "continued" text as one
  // paragraph only when the layout options are given on the first piece.
  const segs = (parts, options = {}) => {
    parts.forEach(([text, bold], i) => {
      const last = i === parts.length - 1;
      doc.font(bold ? 'Times-Bold' : 'Times-Roman').fontSize(options.size || body).fillColor(INK);
      if (i === 0) {
        doc.text(clean(text), options.x, options.y, { width: options.width || width, lineGap: 1.6, continued: !last });
      } else {
        doc.text(clean(text), { continued: !last });
      }
    });
  };

  // Date, title
  doc.font('Times-Roman').fontSize(body).fillColor(INK).text(clean(c.dateLine), left, doc.y, { width, align: 'right' });
  doc.moveDown(0.8);
  doc.font('Times-Bold').fontSize(17).text(clean(c.title), left);
  doc.moveDown(0.15);
  doc.font('Times-Roman').fontSize(9.5).fillColor(MUTED).text(clean(c.subtitle), left);
  doc.moveDown(0.6);
  doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.6).strokeColor(RULE).stroke();
  doc.moveDown(0.7);

  // From / To columns
  const colW = width / 2 - 10;
  const topY = doc.y;
  doc.font('Times-Bold').fontSize(body).fillColor(INK).text(clean(c.fromLabel), left, topY, { width: colW });
  doc.font('Times-Roman').text(c.fromLines.map(clean).join('\n'), { width: colW, lineGap: 1 });
  const leftEnd = doc.y;
  doc.font('Times-Bold').text(clean(c.toLabel), left + width / 2 + 10, topY, { width: colW });
  doc.font('Times-Roman').text(c.toLines.map(clean).join('\n'), { width: colW, lineGap: 1 });
  doc.y = Math.max(leftEnd, doc.y);
  doc.x = left;
  doc.moveDown(0.9);

  // Body
  segs(c.intro, { x: left });
  doc.moveDown(0.5);
  c.changes.forEach((parts) => {
    const y = doc.y;
    doc.font('Times-Roman').fontSize(body).fillColor(INK).text('•', left + 6, y, { width: 10 });
    segs(parts, { x: left + 20, y, width: width - 20 });
    doc.moveDown(0.15);
  });
  doc.x = left;
  doc.moveDown(0.35);
  segs(c.answer, { x: left });
  doc.moveDown(0.5);
  segs(c.refuse, { x: left });

  // Landlord signature
  doc.moveDown(0.8);
  const landlordSig = pngBuffer(opts.landlordSignature);
  if (landlordSig) {
    try { doc.image(landlordSig, left, doc.y, { fit: [160, 40] }); } catch (_) { /* bad image: leave the line blank */ }
    doc.y += 40;
  } else {
    doc.y += 26;
  }
  doc.moveTo(left, doc.y).lineTo(left + 190, doc.y).lineWidth(0.7).strokeColor(INK).stroke();
  doc.moveDown(0.35);
  doc.font('Times-Roman').fontSize(body).fillColor(INK).text(clean(c.landlordSign), left);

  // Tenant's reply
  doc.moveDown(0.9);
  doc.moveTo(left, doc.y).lineTo(left + width, doc.y).dash(3, { space: 3 }).lineWidth(0.8).strokeColor('#b9ab8c').stroke().undash();
  doc.moveDown(0.7);
  segs([[c.replyTitle, true], [` — ${c.replySub}`]], { x: left });
  doc.moveDown(0.5);
  c.options.forEach(([key, text]) => {
    const y = doc.y + 1;
    doc.rect(left, y, 9, 9).lineWidth(0.9).strokeColor(INK).stroke();
    if (opts.tenantAnswer === key) {
      doc.moveTo(left + 1.8, y + 4.8).lineTo(left + 3.8, y + 7.2).lineTo(left + 7.4, y + 1.8).lineWidth(1.3).stroke();
    }
    doc.font('Times-Roman').fontSize(body).fillColor(INK).text(clean(text), left + 16, doc.y, { width: width - 16 });
    doc.moveDown(0.2);
  });
  doc.x = left;
  doc.moveDown(0.6);
  const tenantSig = pngBuffer(opts.tenantSignature);
  if (tenantSig) {
    try { doc.image(tenantSig, left, doc.y, { fit: [160, 40] }); } catch (_) { /* ignore */ }
    doc.y += 40;
    doc.moveTo(left, doc.y).lineTo(left + 190, doc.y).lineWidth(0.7).strokeColor(INK).stroke();
    doc.moveDown(0.35);
    doc.font('Times-Roman').fontSize(body).text(clean(c.tenantSignLabel), left);
    doc.font('Times-Roman').fontSize(9).fillColor(MUTED).text(clean(c.signedOnline(opts.tenantSignedAt || '')), left);
  } else {
    doc.y += 14;
    doc.font('Times-Roman').fontSize(body).fillColor(INK)
      .text(clean(`${c.tenantSignLabel} : ______________________________     ${c.dateLabel} : ________________`), left);
  }

  doc.end();
  return done;
}

module.exports = { buildRenewalNoticePdf };
