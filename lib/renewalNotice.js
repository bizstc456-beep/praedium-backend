// Quebec lease-modification notice ("avis de modification du bail") and the
// renewal follow-up rules. Pure functions so the wording and dates are tested.
//
// What the Civil Code asks of the notice (arts. 1942-1945 C.c.Q.): it's in
// writing, in the language of the lease, states the new rent (or the
// increase in dollars or %), any change to the term, and the time the tenant
// has to refuse: one month from receiving it. A tenant who doesn't answer in
// that month is deemed to accept. If the tenant refuses, the landlord has one
// month from receiving the refusal to apply to the TAL, otherwise the lease
// renews on the same terms.

const { renderEmail, greeting, p, callout, button, divider } = require('./emailLayout');
const { formatCentsCAD } = require('./receipts');

const FR_MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function parts(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(dateStr || ''));
  return m ? { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]) } : null;
}

function toStr(y, mo, d) {
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// Calendar math on "YYYY-MM-DD" strings, no time zones involved.
function addDays(dateStr, n) {
  const p = parts(dateStr);
  if (!p) return null;
  const t = new Date(Date.UTC(p.y, p.mo - 1, p.d + n));
  return t.toISOString().slice(0, 10);
}

function addMonths(dateStr, n) {
  const p = parts(dateStr);
  if (!p) return null;
  const first = new Date(Date.UTC(p.y, p.mo - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return toStr(first.getUTCFullYear(), first.getUTCMonth() + 1, Math.min(p.d, last));
}

function formatLongDate(dateStr, lang) {
  const p = parts(dateStr);
  if (!p) return '';
  if (lang === 'fr') return `${p.d === 1 ? '1er' : p.d} ${FR_MONTHS[p.mo - 1]} ${p.y}`;
  return `${EN_MONTHS[p.mo - 1]} ${p.d}, ${p.y}`;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const multiline = (value) => escapeHtml(value).replace(/\r?\n/g, '<br>');

function percent(oldCents, newCents, lang) {
  if (!oldCents) return '';
  const v = ((newCents - oldCents) / oldCents) * 100;
  const s = (Math.round(v * 100) / 100).toFixed(2);
  return lang === 'fr' ? `${s.replace('.', ',')} %` : `${s}%`;
}

// The notice's wording, as plain data: every paragraph is a list of
// [text, bold] pieces. The HTML preview/email and the PDF both draw from it,
// so the three never say different things.
// d: { landlordName, landlordAddress, landlordPhone, landlordEmail, tenantName,
//      dwelling, leaseEnd (null = indeterminate lease), effectiveDate,
//      currentRent, newRent (cents), newEndDate (null = same term / n.a.),
//      otherChanges, noticeDate }
function noticeContent(lang, d) {
  const fr = lang === 'fr';
  const L = (en, frText) => (fr ? frText : en);
  const money = (c) => formatCentsCAD(c, lang);
  const date = (s) => formatLongDate(s, lang);
  const indeterminate = !d.leaseEnd;
  const diff = (d.newRent || 0) - (d.currentRent || 0);

  const changes = [];
  if (d.newRent && d.newRent !== d.currentRent) {
    changes.push(diff > 0
      ? [[L('The monthly rent will go from ', 'Le loyer mensuel passera de ')], [money(d.currentRent), true], [L(' to ', ' à ')], [money(d.newRent), true],
        [L(`, an increase of ${money(diff)} (${percent(d.currentRent, d.newRent, lang)}).`, `, soit une augmentation de ${money(diff)} (${percent(d.currentRent, d.newRent, lang)}).`)]]
      : [[L('The monthly rent will go from ', 'Le loyer mensuel passera de ')], [money(d.currentRent), true], [L(' to ', ' à ')], [money(d.newRent), true], ['.']]);
  } else {
    changes.push([[L('The monthly rent stays at ', 'Le loyer mensuel demeure à ')], [money(d.currentRent), true], ['.']]);
  }
  if (!indeterminate) {
    changes.push(d.newEndDate
      ? [[L(`The lease will be renewed from ${date(d.effectiveDate)} to `, `Le bail sera reconduit du ${date(d.effectiveDate)} au `)], [date(d.newEndDate), true], ['.']]
      : [[L('The lease will be renewed for the same length of time.', 'Le bail sera reconduit pour la même durée.')]]);
  }
  if (d.otherChanges && String(d.otherChanges).trim()) {
    changes.push([[`${L('Other changes:', 'Autres modifications :')} ${String(d.otherChanges).trim()}`]]);
  }
  changes.push([[L('All other conditions of the lease stay the same.', 'Toutes les autres conditions du bail demeurent les mêmes.')]]);

  const intro = indeterminate
    ? [[L(`I am notifying you that I want to modify the lease of the dwelling at ${d.dwelling} (lease with no fixed term), as follows, starting on `,
      `Je vous avise que je désire modifier le bail du logement situé au ${d.dwelling} (bail à durée indéterminée) de la façon suivante, à compter du `)],
    [date(d.effectiveDate), true], [L(':', ' :')]]
    : [[L(`I am notifying you that I want to modify the lease of the dwelling at ${d.dwelling}, which ends on ${date(d.leaseEnd)}, as follows, starting on `,
      `Je vous avise que je désire modifier le bail du logement situé au ${d.dwelling}, qui se termine le ${date(d.leaseEnd)}, de la façon suivante, à compter du `)],
    [date(d.effectiveDate), true], [L(':', ' :')]];

  return {
    dateLine: `${L('Date', 'Date')} : ${date(d.noticeDate)}`,
    title: L('Notice of lease modification', 'Avis de modification du bail'),
    subtitle: L('Rent increase and change to other conditions of the lease (art. 1942 C.c.Q.)', 'Augmentation de loyer et modification d’autres conditions du bail (art. 1942 C.c.Q.)'),
    fromLabel: L('From (landlord)', 'De (locateur)'),
    fromLines: [d.landlordName, ...String(d.landlordAddress || '').split(/\r?\n/), d.landlordPhone, d.landlordEmail].map((x) => String(x || '').trim()).filter(Boolean),
    toLabel: L('To (tenant)', 'À (locataire)'),
    toLines: [d.tenantName, d.dwelling].filter(Boolean),
    intro,
    changes,
    answer: [[L('Your answer.', 'Votre réponse.'), true], [' '],
      [L('You must answer within ', 'Vous devez répondre dans le ')], [L('one month', 'mois'), true],
      [L(' of receiving this notice. If you do not answer within that time, you are deemed to have accepted these changes.',
        ' suivant la réception du présent avis. Si vous ne répondez pas dans ce délai, vous serez réputé avoir accepté les modifications proposées.')]],
    refuse: [[L('If you refuse, you may stay in the dwelling and the lease is renewed. I may then, within one month of receiving your refusal, apply to the Tribunal administratif du logement to set the rent or rule on the change.',
      'Si vous refusez, vous pouvez continuer d’habiter le logement et le bail est reconduit. Je pourrai alors, dans le mois suivant la réception de votre refus, demander au Tribunal administratif du logement de fixer le loyer ou de statuer sur la modification.')]],
    landlordSign: `${d.landlordName}, ${L('landlord', 'locateur')}`,
    replyTitle: L('Tenant’s answer', 'Réponse du locataire'),
    replySub: L('return to the landlord within one month', 'à remettre au locateur dans le mois'),
    options: [
      ['accepted', L('I accept the changes.', 'J’accepte les modifications.')],
      ['refused', L('I refuse the changes and I will stay in the dwelling.', 'Je refuse les modifications et je continuerai d’habiter le logement.')],
      ['leaving', L('I will leave the dwelling when the lease ends.', 'Je quitterai le logement à la fin du bail.')],
    ],
    tenantSignLabel: L('Tenant’s signature', 'Signature du locataire'),
    dateLabel: L('Date', 'Date'),
    signedOnline: (when) => L(`Signed online in Praedium on ${when}`, `Signé en ligne dans Praedium le ${when}`),
  };
}

const segsHtml = (segs) => segs.map(([text, bold]) => (bold ? `<strong>${multiline(text)}</strong>` : multiline(text))).join('');
const isPngDataUrl = (v) => /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(v || ''));

// opts: { landlordSignature, tenantSignature (PNG data URLs, shown only in
// the app: email clients block them, the PDF attachment carries them),
// tenantAnswer ('accepted' | 'refused' | 'leaving'), tenantSignedAt (text) }
function buildRenewalNoticeHtml(lang, d, opts = {}) {
  const c = noticeContent(lang, d);
  const box = (on) => `<span style="display:inline-block;width:12px;height:12px;border:1.5px solid #231c12;margin-right:8px;vertical-align:-1px;text-align:center;line-height:11px;font-size:11px;font-weight:700">${on ? '✓' : ''}</span>`;
  const sigImg = (src) => (isPngDataUrl(src) ? `<img src="${src}" alt="" style="display:block;height:46px;max-width:200px;margin:0 0 -6px">` : '');
  const landlordSig = sigImg(opts.landlordSignature);
  const tenantSig = sigImg(opts.tenantSignature);

  return `<div class="pd-notice" style="font-family:Georgia,'Times New Roman',serif;color:#231c12;font-size:14px;line-height:1.6">
<p style="margin:0 0 4px;text-align:right">${escapeHtml(c.dateLine)}</p>
<h1 style="font-size:19px;margin:18px 0 4px;letter-spacing:.01em">${escapeHtml(c.title)}</h1>
<p style="margin:0 0 18px;font-size:12.5px;color:#70644c">${escapeHtml(c.subtitle)}</p>
<table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 18px;font-size:13.5px"><tr>
<td style="vertical-align:top;width:50%;padding:0 12px 0 0"><strong>${escapeHtml(c.fromLabel)}</strong><br>${c.fromLines.map(escapeHtml).join('<br>')}</td>
<td style="vertical-align:top;width:50%;padding:0 0 0 12px"><strong>${escapeHtml(c.toLabel)}</strong><br>${c.toLines.map(escapeHtml).join('<br>')}</td>
</tr></table>
<p style="margin:0 0 10px">${segsHtml(c.intro)}</p>
<ul style="margin:0 0 16px;padding-left:20px">${c.changes.map((segs) => `<li style="margin:0 0 6px">${segsHtml(segs)}</li>`).join('')}</ul>
<p style="margin:0 0 10px">${segsHtml(c.answer)}</p>
<p style="margin:0 0 10px">${segsHtml(c.refuse)}</p>
${landlordSig ? `<div class="pd-notice-sigimg" style="margin:18px 0 0">${landlordSig}</div><p class="pd-notice-sign pd-notice-sign-signed" style="margin:0 0 4px">______________________________</p>` : '<p class="pd-notice-sign" style="margin:26px 0 4px">______________________________</p>'}
<p style="margin:0 0 24px">${escapeHtml(c.landlordSign)}</p>
<div class="pd-notice-reply" style="border-top:1.5px dashed #b9ab8c;padding-top:16px">
<p style="margin:0 0 10px"><strong>${escapeHtml(c.replyTitle)}</strong> — ${escapeHtml(c.replySub)}</p>
${c.options.map(([key, text], i) => `<p style="margin:0 0 ${i === c.options.length - 1 ? 16 : 6}px">${box(opts.tenantAnswer === key)}${escapeHtml(text)}</p>`).join('\n')}
${tenantSig
    ? `<div style="display:flex;align-items:flex-end;gap:24px;flex-wrap:wrap"><div>${tenantSig}<p style="margin:0">______________________</p><p style="margin:0;font-size:12px">${escapeHtml(c.tenantSignLabel)}</p></div><p style="margin:0 0 18px;font-size:12px;color:#70644c">${escapeHtml(c.signedOnline(opts.tenantSignedAt || ''))}</p></div>`
    : `<p style="margin:0">${escapeHtml(c.tenantSignLabel)} : ______________________ &nbsp; ${escapeHtml(c.dateLabel)} : ____________</p>`}
</div>
</div>`;
}

// opts.portal: the tenant has a portal account and can answer online.
function buildRenewalNoticeEmail(lang, d, opts = {}) {
  const fr = lang === 'fr';
  const subject = fr
    ? `Avis de modification du bail : ${d.dwelling}`
    : `Notice of lease modification: ${d.dwelling}`;
  const html = renderEmail({
    lang: fr ? 'fr' : 'en',
    preheader: fr ? `Avis de ${d.landlordName} pour ${d.dwelling}` : `Notice from ${d.landlordName} for ${d.dwelling}`,
    eyebrow: fr ? 'Renouvellement du bail' : 'Lease renewal',
    title: fr ? 'Avis de modification du bail' : 'Notice of lease modification',
    blocks: [
      greeting(fr ? 'fr' : 'en', String(d.tenantName || '').split(' ')[0]),
      p(fr
        ? `Voici l’avis de modification de votre bail de la part de <strong>${escapeHtml(d.landlordName)}</strong>. L’avis signé est joint en PDF.`
        : `Here is a notice of modification of your lease from <strong>${escapeHtml(d.landlordName)}</strong>. The signed notice is attached as a PDF.`),
      callout(fr
        ? `Vous avez <strong>un mois</strong> après sa réception pour répondre à votre locateur${opts.portal ? ', directement dans votre portail locataire' : ''}.`
        : `You have <strong>one month</strong> after receiving it to answer your landlord${opts.portal ? ', right from your tenant portal' : ''}.`),
      opts.portal ? button(fr ? 'Répondre en ligne' : 'Answer online', 'https://app.praedium.pro/tenant') : '',
      divider(),
      `<tr><td style="padding:0 0 20px 0;font-size:14px;line-height:1.55;color:#3d352a;">${buildRenewalNoticeHtml(lang, d)}</td></tr>`,
    ],
    footer: fr ? 'Envoyé avec Praedium au nom de votre propriétaire.' : 'Sent with Praedium on behalf of your landlord.',
  });
  return { subject, html };
}

// What the landlord has to do next, from the stored renewal fields.
// today: "YYYY-MM-DD".
function renewalFollowUp(tenant, today) {
  const sentAt = tenant.renewal_notice_sent_at ? String(tenant.renewal_notice_sent_at).slice(0, 10) : null;
  if (!sentAt) return null;
  const response = tenant.renewal_response || null;
  if (response === 'refused') {
    const refusedOn = tenant.renewal_response_at ? String(tenant.renewal_response_at).slice(0, 10) : sentAt;
    const deadline = addMonths(refusedOn, 1);
    return { stage: 'refused', tal_deadline: deadline, days_left: daysBetween(today, deadline) };
  }
  if (response === 'accepted') return { stage: 'accepted', effective_date: tenant.renewal_effective_date || null };
  if (response === 'leaving') return { stage: 'leaving' };
  // No answer yet. The month runs from when the tenant receives the notice;
  // a few days of delivery time are added so we never tell the landlord the
  // month is over too early.
  const answerBy = addDays(addMonths(sentAt, 1), 5);
  return { stage: today > answerBy ? 'deemed_accepted' : 'waiting', answer_by: answerBy };
}

function daysBetween(a, b) {
  const pa = parts(a); const pb = parts(b);
  if (!pa || !pb) return null;
  return Math.round((Date.UTC(pb.y, pb.mo - 1, pb.d) - Date.UTC(pa.y, pa.mo - 1, pa.d)) / 86400000);
}

// On the effective date of an accepted change, the new rent and the new
// lease end apply and the renewal fields reset for next year. The lease
// start date is kept so payment history stays attached to the tenancy.
function planRenewalRollover(tenant, today) {
  if (tenant.renewal_response !== 'accepted') return null;
  if (!tenant.renewal_effective_date || String(tenant.renewal_effective_date).slice(0, 10) > today) return null;
  const updates = {
    renewal_notice_sent_at: null,
    renewal_new_rent: null,
    renewal_effective_date: null,
    renewal_new_end_date: null,
    renewal_response: null,
    renewal_response_at: null,
  };
  if (tenant.renewal_new_rent) updates.rent_amount = tenant.renewal_new_rent;
  if (tenant.is_month_to_month) {
    updates.planned_rent_change_date = null;
  } else if (tenant.lease_end_date) {
    const oldEnd = String(tenant.lease_end_date).slice(0, 10);
    updates.lease_end_date = tenant.renewal_new_end_date
      ? String(tenant.renewal_new_end_date).slice(0, 10)
      : addMonths(oldEnd, 12);
  }
  return updates;
}

module.exports = {
  noticeContent,
  isPngDataUrl,
  addDays,
  addMonths,
  daysBetween,
  formatLongDate,
  escapeHtml,
  buildRenewalNoticeHtml,
  buildRenewalNoticeEmail,
  renewalFollowUp,
  planRenewalRollover,
};
