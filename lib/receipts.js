// Rent receipts: number, money formatting and the bilingual receipt email.
// Pure functions (no database), so they can be unit-tested on their own.
const { renderEmail, figure, details, note } = require('./emailLayout');

// The receipt number comes from the payment's own id, so the same payment
// always shows the same number (in the email, the app and the tenant portal).
function receiptNumberFor(paymentId) {
  const raw = String(paymentId || '').replace(/-/g, '');
  if (/^\d+$/.test(raw)) return `R-${raw.padStart(6, '0')}`;
  return `R-${raw.slice(0, 8).toUpperCase()}`;
}

function formatCentsCAD(cents, lang = 'en') {
  return new Intl.NumberFormat(lang === 'fr' ? 'fr-CA' : 'en-CA', { style: 'currency', currency: 'CAD' })
    .format((Number(cents) || 0) / 100);
}

function generateReceipt(payment, { tenantName, landlordName, address, unitLabel }) {
  return {
    receipt_number: receiptNumberFor(payment.id),
    payment_id: payment.id,
    tenant_name: tenantName,
    landlord_name: landlordName,
    address: address || null,
    unit_label: unitLabel || null,
    amount: payment.amount,
    payment_date: payment.payment_date,
    payment_method: payment.payment_method || null,
    issued_at: new Date().toISOString()
  };
}

const RECEIPT_METHODS = {
  en: { 'e-transfer': 'Interac e-Transfer', cheque: 'Cheque', cash: 'Cash', card: 'Card' },
  fr: { 'e-transfer': 'Virement Interac', cheque: 'Chèque', cash: 'Argent comptant', card: 'Carte' }
};

function escapeReceiptHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Bilingual rent receipt email, in the tenant's language.
function buildRentReceiptEmail(language, r) {
  const fr = language === 'fr';
  const locale = fr ? 'fr-CA' : 'en-CA';
  const dateStr = r.payment_date
    ? new Date(String(r.payment_date).slice(0, 10) + 'T12:00:00Z').toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
    : '';
  const amount = formatCentsCAD(r.amount, fr ? 'fr' : 'en');
  const method = (RECEIPT_METHODS[fr ? 'fr' : 'en'][r.payment_method]) || r.payment_method || '—';
  // Same rule as the app's formatUnitLabel: "Unit 1" stays "Unit 1", "1" becomes "Unit 1".
  const rawUnit = String(r.unit_label || '').trim();
  const unit = !rawUnit ? null
    : /^(unit|suite|apt|apartment|logement|local|unité|unite)\b/i.test(rawUnit) ? rawUnit
    : `${fr ? 'Logement' : 'Unit'} ${rawUnit}`;
  const place = [r.address, unit].filter(Boolean).join(' · ');
  const subject = fr ? `Reçu de loyer ${r.receipt_number} - ${amount}` : `Rent receipt ${r.receipt_number} - ${amount}`;
  const e = escapeReceiptHtml;
  const html = renderEmail({
    lang: fr ? 'fr' : 'en',
    preheader: fr ? `Reçu de loyer de ${amount}` : `Rent receipt for ${amount}`,
    eyebrow: `${fr ? 'Reçu de loyer' : 'Rent receipt'} · ${r.receipt_number}`,
    blocks: [
      figure(e(amount), `${fr ? 'Reçu le' : 'Received on'} ${e(dateStr)}`),
      details([
        [fr ? 'Locataire' : 'Tenant', e(r.tenant_name)],
        [fr ? 'Logement' : 'Property', place ? e(place) : ''],
        [fr ? 'Mode de paiement' : 'Payment method', e(method)],
        [fr ? 'Reçu par' : 'Received by', r.landlord_name ? e(r.landlord_name) : ''],
        [fr ? 'Numéro de reçu' : 'Receipt number', e(r.receipt_number)],
      ]),
      note(fr ? 'Conservez ce courriel comme preuve de paiement. Si vous avez accès au portail locataire Praedium, vos reçus s’y trouvent aussi.' : 'Keep this email as proof of payment. If you have access to the Praedium tenant portal, your receipts are there too.'),
    ],
    footer: fr ? 'Envoyé avec Praedium au nom de votre propriétaire.' : 'Sent with Praedium on behalf of your landlord.',
  });
  return { subject, html };
}

module.exports = { receiptNumberFor, formatCentsCAD, generateReceipt, buildRentReceiptEmail, RECEIPT_METHODS };
