// Interac e-Transfer tracking: reading the deposit notification emails a
// landlord forwards to Praedium, and matching them to a tenant.
// Pure functions (no database) so the parsing and matching rules are tested.

// Text of an email: prefer the plain-text part, else strip the HTML.
function emailText({ text, html }) {
  if (text && text.trim()) return text;
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&#39;|&rsquo;/gi, '’')
    .replace(/&eacute;/gi, 'é')
    .replace(/&egrave;/gi, 'è')
    .replace(/&agrave;/gi, 'à')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+/g, ' ');
}

// "$1,300.00", "1 300,00 $", "1300.00 $", "$1300" -> cents
function parseAmount(raw) {
  let s = String(raw || '').replace(/[\s  $]/g, '').replace(/CAD/i, '');
  if (!s) return null;
  if (/,\d{2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

const AMOUNT_EN = /\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{2})?|\d+(?:\.\d{2})?)/;
const AMOUNT_FR = /(\d{1,3}(?:[\s  ]\d{3})*(?:,\d{2})?|\d+(?:,\d{2})?)\s?\$/;

// Recognises an Interac e-Transfer deposit notification (French or English,
// forwarded or not). Returns null for anything else, including money
// *requests* and transfers the landlord sent.
function parseInteracEmail({ subject = '', text = '', html = '', from = '' }) {
  const body = emailText({ text, html });
  const all = `${subject}\n${body}`;
  if (!/interac/i.test(all)) return null;
  if (/(requested money|request(ed)? (for )?money|vous demande|demande de fonds|demandé des fonds)/i.test(subject)) return null;

  let sender = null;
  let lang = null;
  const subj = subject.replace(/^\s*((fwd?|tr|fw)\s*:\s*)+/i, '');
  let m = subj.match(/INTERAC\s*e-?Transfer\s*:?\s*(.+?)\s+(?:has\s+)?sent you (?:money|\$|a payment)/i)
    || body.match(/(?:^|\n)\s*(?:Hi|Hello)[^\n]*\n+\s*(.+?)\s+(?:has\s+)?sent you\s+\$/i)
    || body.match(/([A-ZÀ-Ý][^\n]{1,80}?)\s+(?:has\s+)?sent you\s+\$/);
  if (m) { sender = m[1]; lang = 'en'; }
  if (!sender) {
    m = subj.match(/Virement\s+INTERAC\s*:?\s*(.+?)\s+vous a (?:envoyé|transféré)/i)
      || body.match(/([A-ZÀ-Ý][^\n]{1,80}?)\s+vous a (?:envoyé|transféré)\s+/);
    if (m) { sender = m[1]; lang = 'fr'; }
  }
  if (!sender) return null;
  sender = sender.replace(/^(INTERAC\s*e-?Transfer|Virement\s+INTERAC)\s*:?\s*/i, '').replace(/[.:,]+$/, '').trim();

  // Amount: the one right after "sent you" / "vous a envoyé", else the first.
  let amount = null;
  const afterSent = all.split(/sent you|vous a (?:envoyé|transféré)/i)[1] || '';
  const tryAmount = (s) => {
    const fr = s.match(AMOUNT_FR);
    const en = s.match(AMOUNT_EN);
    const firstIdx = (x) => (x ? s.indexOf(x[0]) : Infinity);
    const pick = firstIdx(en) <= firstIdx(fr) ? en : fr;
    return pick ? parseAmount(pick[1]) : null;
  };
  amount = tryAmount(afterSent.slice(0, 200)) || tryAmount(body);
  if (!amount) return null;

  const ref = all.match(/(?:Reference\s*(?:Number|No\.?|#)|Num[ée]ro\s+de\s+r[ée]f[ée]rence|R[ée]f[ée]rence)\s*:?\s*([A-Za-z0-9]{6,})/i);
  const msg = body.match(/(?:^|\n)\s*(?:Message|Message de l['’]exp[ée]diteur|Memo)\s*:?\s*\n?\s*([^\n]{1,300})/i);
  const deposited = /(automatically deposited|has been deposited|deposited into your|d[ée]pos[ée]s?\s+automatiquement|ont [ée]t[ée] d[ée]pos[ée]s|a [ée]t[ée] d[ée]pos[ée])/i.test(all);

  return {
    sender,
    amount,
    reference: ref ? ref[1] : null,
    message: msg ? msg[1].trim() : null,
    deposited,
    lang: lang || (/[àéè]/.test(body) ? 'fr' : 'en'),
    // Only the real sender header counts: Interac's address quoted in the
    // body of a hand-forwarded or edited email doesn't.
    fromInterac: /@(?:[a-z0-9-]+\.)*interac\.ca>?$/i.test(String(from).trim()),
  };
}

// Gmail sends a confirmation code to the address you forward to.
function parseGmailForwardingConfirmation({ subject = '', text = '', html = '', from = '' }) {
  if (!/forwarding-noreply@google\.com/i.test(from) && !/Gmail Forwarding Confirmation|Confirmation de transfert Gmail/i.test(subject)) return null;
  const body = emailText({ text, html });
  const code = (subject.match(/\(#\s*(\d{6,})\)/) || body.match(/(?:confirmation code|code de confirmation)\s*:?\s*(\d{6,})/i) || [])[1] || null;
  // Gmail now often sends only a link. Take it from the HTML link if there
  // is one (plain text can wrap it over two lines), else from the text.
  const LINK = /https:\/\/mail(?:-settings)?\.google\.com\/mail\/[^\s"'<>]+/i;
  const href = (String(html || '').match(/href=["'](https:\/\/mail(?:-settings)?\.google\.com\/mail\/[^"']+)["']/i) || [])[1];
  let link = href ? href.replace(/&amp;/g, '&') : null;
  if (!link) {
    // Rejoin a link the plain text wrapped onto the next line.
    const joined = String(text || body).replace(/(https:\/\/mail(?:-settings)?\.google\.com\/mail\/[^\s"'<>]*-)\r?\n([^\s"'<>]+)/i, '$1$2');
    link = (joined.match(LINK) || [])[0] || null;
  }
  if (!code && !link) return null;
  const forwardingFrom = (subject.match(/from\s+([^\s]+@[^\s]+)/i) || subject.match(/de\s+([^\s]+@[^\s]+)/i) || [])[1] || null;
  return { code, link, forwardingFrom };
}

const normalize = (s) => String(s || '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

// How closely a sender name matches a tenant name (0..1).
function nameScore(sender, tenantName) {
  const a = normalize(sender);
  const b = normalize(tenantName);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = a.split(' ');
  const tb = b.split(' ');
  const shared = ta.filter((w) => w.length > 1 && tb.includes(w));
  if (!shared.length) return 0;
  // "M ROY" vs "Marie Roy": initial + last name
  const initialsOk = ta.every((w) => tb.includes(w) || (w.length === 1 && tb.some((x) => x.startsWith(w))));
  if (initialsOk) return 0.9;
  return shared.length / Math.max(ta.length, tb.length);
}

// tenants: [{ id, name, rent_amount, pending_amount?, etransfer_senders?: [] }]
// Returns { tenantId, confidence: 'high' | 'low' | 'none', reason }.
// 'high' = record automatically; 'low' = suggest, landlord confirms.
function matchTenant(parsed, tenants) {
  const senderKey = normalize(parsed.sender);
  const candidates = tenants.map((t) => {
    const known = (t.etransfer_senders || []).map(normalize).includes(senderKey);
    const score = known ? 1 : nameScore(parsed.sender, t.name);
    const amountOk = parsed.amount === t.rent_amount || (t.pending_amount && parsed.amount === t.pending_amount);
    return { t, known, score, amountOk };
  }).filter((c) => c.score > 0 || c.amountOk);

  const strong = candidates.filter((c) => c.known || c.score >= 0.9);
  if (strong.length === 1) {
    const c = strong[0];
    if (c.known || c.amountOk) return { tenantId: c.t.id, confidence: 'high', reason: c.known ? 'known_sender' : 'name_and_amount' };
    return { tenantId: c.t.id, confidence: 'low', reason: 'name_only' };
  }
  if (strong.length > 1) {
    const byAmount = strong.filter((c) => c.amountOk);
    if (byAmount.length === 1) return { tenantId: byAmount[0].t.id, confidence: 'high', reason: 'name_and_amount' };
    return { tenantId: null, confidence: 'none', reason: 'several_tenants' };
  }
  const partial = candidates.filter((c) => c.score >= 0.5).sort((x, y) => y.score - x.score);
  if (partial.length) return { tenantId: partial[0].t.id, confidence: 'low', reason: 'partial_name' };
  const byAmountOnly = candidates.filter((c) => c.amountOk);
  if (byAmountOnly.length === 1) return { tenantId: byAmountOnly[0].t.id, confidence: 'low', reason: 'amount_only' };
  return { tenantId: null, confidence: 'none', reason: 'no_match' };
}

module.exports = { emailText, parseAmount, parseInteracEmail, parseGmailForwardingConfirmation, nameScore, matchTenant, normalize };
