// Owner statements: what a property manager reports to the owner of the
// buildings they manage -- rent collected, expenses paid, the management fee
// and the net -- for a month (or any date range), plus payouts sent.
const PDFDocument = require('pdfkit');

const CATEGORIES = {
  en: { repairs: 'Repairs and maintenance', insurance: 'Insurance', taxes: 'Property and school taxes', mortgage: 'Mortgage', utilities: 'Utilities', management: 'Management', other: 'Other' },
  fr: { repairs: 'Réparations et entretien', insurance: 'Assurances', taxes: 'Taxes municipales et scolaires', mortgage: 'Hypothèque', utilities: 'Services publics', management: 'Gestion', other: 'Autres' },
};

function monthRange(month) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}` };
}

const inRange = (d, r) => { const s = String(d || '').slice(0, 10); return s >= r.from && s <= r.to; };

// data: { properties, tenants, payments, expenses, payouts }, range {from,to}, feePct
function computeStatement(data, range, feePct = 0) {
  const pct = Math.max(0, Math.min(100, Number(feePct) || 0));
  const tenantProp = Object.fromEntries((data.tenants || []).map((t) => [t.id, t.property_id]));
  const tenantName = Object.fromEntries((data.tenants || []).map((t) => [t.id, t]));
  const props = (data.properties || []).map((p) => {
    const payments = (data.payments || [])
      .filter((x) => tenantProp[x.tenant_id] === p.id && (!x.status || x.status === 'paid') && inRange(x.payment_date, range))
      .map((x) => ({ date: String(x.payment_date).slice(0, 10), tenant: (tenantName[x.tenant_id] || {}).name || '', unit: (tenantName[x.tenant_id] || {}).unit_label || '', amount: Number(x.amount) || 0, method: x.payment_method || null }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const expenses = (data.expenses || [])
      .filter((x) => x.property_id === p.id && inRange(x.expense_date, range))
      .map((x) => ({ date: String(x.expense_date).slice(0, 10), category: x.category || 'other', notes: x.notes || '', amount: Number(x.amount) || 0 }))
      .sort((a, b) => a.date.localeCompare(b.date));
    const rent = payments.reduce((s, x) => s + x.amount, 0);
    const exp = expenses.reduce((s, x) => s + x.amount, 0);
    const fee = Math.round((rent * pct) / 100);
    return { id: p.id, address: [p.address, p.city].filter(Boolean).join(', '), payments, expenses, rent, expenses_total: exp, fee, net: rent - exp - fee };
  });
  const totals = props.reduce((t, p) => ({ rent: t.rent + p.rent, expenses: t.expenses + p.expenses_total, fee: t.fee + p.fee, net: t.net + p.net }), { rent: 0, expenses: 0, fee: 0, net: 0 });
  const payouts = (data.payouts || []).filter((x) => inRange(x.payout_date, range))
    .map((x) => ({ date: String(x.payout_date).slice(0, 10), amount: Number(x.amount) || 0, method: x.method || '', note: x.note || '' }));
  const paidOut = payouts.reduce((s, x) => s + x.amount, 0);
  return { range, fee_pct: pct, properties: props, totals, payouts, paid_out: paidOut, balance: totals.net - paidOut };
}

const clean = (s) => String(s == null ? '' : s).replace(/[  ]/g, ' ');

// meta: { lang, ownerName, managerName, periodLabel, formatMoney(cents), formatDate(str) }
function buildOwnerStatementPdf(st, meta) {
  const fr = meta.lang === 'fr';
  const L = fr
    ? { title: 'Relevé du propriétaire', period: 'Période', owner: 'Propriétaire', manager: 'Gestionnaire', summary: 'Sommaire', rent: 'Loyers perçus', expenses: 'Dépenses', fee: `Frais de gestion (${st.fee_pct} %)`, net: 'Revenu net', payouts: 'Versements au propriétaire', balance: 'Solde à verser', date: 'Date', tenant: 'Locataire', unit: 'Logement', amount: 'Montant', category: 'Catégorie', details: 'Détails', none: 'Aucune transaction pour cette période.', method: 'Mode', page: 'Page' }
    : { title: 'Owner statement', period: 'Period', owner: 'Owner', manager: 'Manager', summary: 'Summary', rent: 'Rent collected', expenses: 'Expenses', fee: `Management fee (${st.fee_pct}%)`, net: 'Net income', payouts: 'Payouts to owner', balance: 'Balance due to owner', date: 'Date', tenant: 'Tenant', unit: 'Unit', amount: 'Amount', category: 'Category', details: 'Details', none: 'No transactions in this period.', method: 'Method', page: 'Page' };
  const cats = CATEGORIES[fr ? 'fr' : 'en'];
  const money = meta.formatMoney;
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 50, bottom: 50, left: 54, right: 54 }, bufferPages: true, info: { Title: L.title } });
  const chunks = [];
  doc.on('data', (b) => chunks.push(b));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const INK = '#231c12'; const MUTED = '#70644c'; const RULE = '#d9ccb0'; const SOFT = '#f6efdf';
  const left = doc.page.margins.left;
  const width = doc.page.width - left - doc.page.margins.right;
  const ensure = (h) => { if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage(); };

  doc.font('Helvetica-Bold').fontSize(18).fillColor(INK).text(clean(L.title), left, doc.y, { width });
  doc.font('Helvetica').fontSize(10).fillColor(MUTED).text(clean(`${L.period} : ${meta.periodLabel}`));
  doc.moveDown(0.4);
  doc.font('Helvetica').fontSize(10).fillColor(INK).text(clean(`${L.owner} : ${meta.ownerName || ''}`));
  if (meta.managerName) doc.text(clean(`${L.manager} : ${meta.managerName}`));
  doc.moveDown(0.6);
  doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.6).strokeColor(RULE).stroke();
  doc.moveDown(0.6);

  const row = (label, value, bold) => {
    const y = doc.y;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(10.5).fillColor(INK).text(clean(label), left, y, { width: width * 0.65 });
    doc.text(clean(value), left + width * 0.65, y, { width: width * 0.35, align: 'right' });
    doc.moveDown(0.25);
  };
  doc.font('Helvetica-Bold').fontSize(12).fillColor(INK).text(clean(L.summary), left);
  doc.moveDown(0.3);
  row(L.rent, money(st.totals.rent));
  row(L.expenses, `– ${money(st.totals.expenses)}`);
  if (st.fee_pct) row(L.fee, `– ${money(st.totals.fee)}`);
  doc.moveTo(left + width * 0.5, doc.y).lineTo(left + width, doc.y).lineWidth(0.4).strokeColor(RULE).stroke();
  doc.moveDown(0.25);
  row(L.net, money(st.totals.net), true);
  if (st.payouts.length) {
    row(L.payouts, `– ${money(st.paid_out)}`);
    row(L.balance, money(st.balance), true);
  }

  const table = (cols, rows) => {
    const xs = [];
    cols.reduce((x, c) => { xs.push(x); return x + c.w * width; }, left);
    const head = doc.y;
    cols.forEach((c, i) => doc.font('Helvetica').fontSize(7.5).fillColor(MUTED).text(clean(c.label).toUpperCase(), xs[i], head, { width: c.w * width - 6, align: c.right ? 'right' : 'left', characterSpacing: 0.3 }));
    doc.y = head + 12;
    rows.forEach((r) => {
      doc.font('Helvetica').fontSize(9.5);
      const h = Math.max(...r.map((v, i) => doc.heightOfString(clean(v), { width: cols[i].w * width - 6 }))) + 5;
      ensure(h);
      const y = doc.y;
      r.forEach((v, i) => doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(clean(v), xs[i], y + 2, { width: cols[i].w * width - 6, align: cols[i].right ? 'right' : 'left' }));
      doc.y = y + h;
      doc.moveTo(left, doc.y).lineTo(left + width, doc.y).lineWidth(0.3).strokeColor(RULE).stroke();
    });
    doc.x = left;
  };

  st.properties.forEach((p) => {
    ensure(80);
    doc.moveDown(1);
    const hy = doc.y;
    doc.rect(left, hy, width, 22).fill(SOFT);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(clean(p.address), left + 8, hy + 6, { width: width * 0.6, height: 14, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(10).fillColor(INK).text(clean(`${L.net} : ${money(p.net)}`), left + width * 0.6, hy + 7, { width: width * 0.4 - 8, align: 'right' });
    doc.x = left;
    doc.y = hy + 30;
    if (!p.payments.length && !p.expenses.length) {
      doc.font('Helvetica').fontSize(9.5).fillColor(MUTED).text(clean(L.none), left);
      return;
    }
    if (p.payments.length) {
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(clean(`${L.rent} · ${money(p.rent)}`), left);
      doc.moveDown(0.2);
      table([{ label: L.date, w: 0.18 }, { label: L.tenant, w: 0.42 }, { label: L.unit, w: 0.15 }, { label: L.amount, w: 0.25, right: true }],
        p.payments.map((x) => [meta.formatDate(x.date), x.tenant, x.unit, money(x.amount)]));
      doc.moveDown(0.5);
    }
    if (p.expenses.length) {
      ensure(40);
      doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(clean(`${L.expenses} · ${money(p.expenses_total)}`), left);
      doc.moveDown(0.2);
      table([{ label: L.date, w: 0.18 }, { label: L.category, w: 0.3 }, { label: L.details, w: 0.27 }, { label: L.amount, w: 0.25, right: true }],
        p.expenses.map((x) => [meta.formatDate(x.date), cats[x.category] || x.category, x.notes, money(x.amount)]));
    }
  });

  if (st.payouts.length) {
    ensure(60);
    doc.moveDown(1);
    doc.font('Helvetica-Bold').fontSize(11).fillColor(INK).text(clean(L.payouts), left);
    doc.moveDown(0.2);
    table([{ label: L.date, w: 0.18 }, { label: L.method, w: 0.22 }, { label: L.details, w: 0.35 }, { label: L.amount, w: 0.25, right: true }],
      st.payouts.map((x) => [meta.formatDate(x.date), x.method, x.note, money(x.amount)]));
  }

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const ob = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED).text(`Praedium · ${L.page} ${i + 1} / ${range.count}`, left, doc.page.height - 32, { width, align: 'right', lineBreak: false });
    doc.page.margins.bottom = ob;
  }
  doc.end();
  return done;
}

module.exports = { computeStatement, buildOwnerStatementPdf, monthRange, CATEGORIES };
