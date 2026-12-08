const r = require('../lib/renewalNotice');

const base = {
  landlordName: 'Felix Tremblay',
  landlordAddress: '12 rue Principale\nSaint-Constant QC',
  landlordPhone: '514-555-0100',
  landlordEmail: 'owner@example.com',
  tenantName: 'Marie Roy',
  dwelling: '45 rue Lanctôt, Saint-Constant, app. 2',
  leaseEnd: '2027-06-30',
  effectiveDate: '2027-07-01',
  currentRent: 125000,
  newRent: 130000,
  newEndDate: '2028-06-30',
  otherChanges: '',
  noticeDate: '2027-01-15',
};

describe('date helpers', () => {
  test('addMonths clamps to the end of short months', () => {
    expect(r.addMonths('2027-01-31', 1)).toBe('2027-02-28');
    expect(r.addMonths('2027-06-30', 12)).toBe('2028-06-30');
    expect(r.addMonths('2027-12-15', 1)).toBe('2028-01-15');
  });
  test('addDays crosses months and years', () => {
    expect(r.addDays('2027-06-30', 1)).toBe('2027-07-01');
    expect(r.addDays('2027-12-31', 1)).toBe('2028-01-01');
  });
  test('long dates in each language', () => {
    expect(r.formatLongDate('2027-07-01', 'fr')).toBe('1er juillet 2027');
    expect(r.formatLongDate('2027-07-15', 'fr')).toBe('15 juillet 2027');
    expect(r.formatLongDate('2027-07-01', 'en')).toBe('July 1, 2027');
  });
});

describe('buildRenewalNoticeHtml', () => {
  test('French notice states the old and new rent, the increase, the term and the one-month answer', () => {
    const html = r.buildRenewalNoticeHtml('fr', base).replace(/[\u00a0\u202f]/g, ' ');
    expect(html).toContain('Avis de modification du bail');
    expect(html).toContain('1 250,00 $');
    expect(html).toContain('1 300,00 $');
    expect(html).toContain('50,00 $');
    expect(html).toContain('4,00 %');
    expect(html).toContain('30 juin 2028');
    expect(html).toContain('qui se termine le 30 juin 2027');
    expect(html).toContain('mois');
    expect(html).toContain('réputé avoir accepté');
    expect(html).toContain('Tribunal administratif du logement');
    expect(html).toContain('Je quitterai le logement');
  });

  test('English notice for an indeterminate lease has no end date or renewal term', () => {
    const html = r.buildRenewalNoticeHtml('en', { ...base, leaseEnd: null, newEndDate: null });
    expect(html).toContain('Notice of lease modification');
    expect(html).toContain('lease with no fixed term');
    expect(html).not.toContain('which ends on');
    expect(html).not.toContain('will be renewed');
    expect(html).toContain('$1,300.00');
  });

  test('rent that stays the same is stated, other changes are included', () => {
    const html = r.buildRenewalNoticeHtml('en', { ...base, newRent: 125000, otherChanges: 'Parking spot #4 added' });
    expect(html).toContain('stays at');
    expect(html).toContain('Parking spot #4 added');
  });

  test('user text is escaped', () => {
    const html = r.buildRenewalNoticeHtml('en', { ...base, tenantName: '<script>x</script>', otherChanges: '<b>hi</b>' });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;b&gt;hi&lt;/b&gt;');
  });

  test('email wraps the notice with a subject naming the dwelling', () => {
    const { subject, html } = r.buildRenewalNoticeEmail('fr', base);
    expect(subject).toContain('45 rue Lanctôt');
    expect(html).toContain('Bonjour Marie');
    expect(html).toContain('Avis de modification du bail');
  });
});

describe('renewalFollowUp', () => {
  test('no notice sent means nothing to follow up', () => {
    expect(r.renewalFollowUp({}, '2027-01-20')).toBeNull();
  });
  test('waiting for the answer, then deemed accepted after a month (+5 days delivery)', () => {
    const t = { renewal_notice_sent_at: '2027-01-15T14:00:00Z' };
    expect(r.renewalFollowUp(t, '2027-02-10')).toEqual({ stage: 'waiting', answer_by: '2027-02-20' });
    expect(r.renewalFollowUp(t, '2027-02-21').stage).toBe('deemed_accepted');
  });
  test('a refusal gives the landlord one month to apply to the TAL', () => {
    const t = { renewal_notice_sent_at: '2027-01-15', renewal_response: 'refused', renewal_response_at: '2027-02-03' };
    expect(r.renewalFollowUp(t, '2027-02-24')).toEqual({ stage: 'refused', tal_deadline: '2027-03-03', days_left: 7 });
  });
});

describe('planRenewalRollover', () => {
  const accepted = {
    renewal_response: 'accepted',
    renewal_effective_date: '2027-07-01',
    renewal_new_rent: 130000,
    renewal_new_end_date: '2028-06-30',
    lease_end_date: '2027-06-30',
    is_month_to_month: false,
  };
  test('nothing happens before the effective date or without an acceptance', () => {
    expect(r.planRenewalRollover(accepted, '2027-06-30')).toBeNull();
    expect(r.planRenewalRollover({ ...accepted, renewal_response: 'refused' }, '2027-07-01')).toBeNull();
  });
  test('on the effective date the new rent and lease end apply and the fields reset', () => {
    const u = r.planRenewalRollover(accepted, '2027-07-01');
    expect(u.rent_amount).toBe(130000);
    expect(u.lease_end_date).toBe('2028-06-30');
    expect(u.renewal_notice_sent_at).toBeNull();
    expect(u.renewal_response).toBeNull();
    expect(u).not.toHaveProperty('lease_start_date');
  });
  test('without a new end date the lease is extended by 12 months', () => {
    const u = r.planRenewalRollover({ ...accepted, renewal_new_end_date: null }, '2027-07-02');
    expect(u.lease_end_date).toBe('2028-06-30');
  });
  test('month-to-month: the new rent applies and the planned date clears', () => {
    const u = r.planRenewalRollover({ ...accepted, is_month_to_month: true, lease_end_date: null }, '2027-07-01');
    expect(u.rent_amount).toBe(130000);
    expect(u.planned_rent_change_date).toBeNull();
    expect(u).not.toHaveProperty('lease_end_date');
  });
});

describe('signatures', () => {
  const sig = 'data:image/png;base64,iVBORw0KGgo=';
  test('the landlord signature and the tenant answer show in the app version', () => {
    const html = r.buildRenewalNoticeHtml('en', base, { landlordSignature: sig, tenantSignature: sig, tenantAnswer: 'refused', tenantSignedAt: 'Jan 20, 2027' });
    expect(html.match(/<img /g)).toHaveLength(2);
    expect(html).toContain('Signed online in Praedium on Jan 20, 2027');
    expect(html).toContain('✓</span>I refuse');
  });
  test('anything that is not a PNG data URL is ignored', () => {
    const html = r.buildRenewalNoticeHtml('en', base, { landlordSignature: 'javascript:alert(1)' });
    expect(html).not.toContain('<img');
    expect(r.isPngDataUrl('data:image/png;base64,AAAA')).toBe(true);
    expect(r.isPngDataUrl('data:image/svg+xml;base64,AAAA')).toBe(false);
  });
  test('the email mentions the PDF and offers to answer online for portal tenants', () => {
    const { html } = r.buildRenewalNoticeEmail('en', base, { portal: true });
    expect(html).toContain('attached as a PDF');
    expect(html).toContain('Answer online');
    expect(r.buildRenewalNoticeEmail('en', base).html).not.toContain('Answer online');
  });
});

describe('buildRenewalNoticePdf', () => {
  const { buildRenewalNoticePdf } = require('../lib/renewalPdf');
  test('makes a one-page PDF in each language', async () => {
    for (const lang of ['en', 'fr']) {
      const pdf = await buildRenewalNoticePdf(lang, { ...base, otherChanges: 'Parking space no. 4 is now included.' }, { tenantAnswer: 'accepted' });
      const text = pdf.toString('latin1');
      expect(text.startsWith('%PDF')).toBe(true);
      expect((text.match(/\/Type \/Page\b/g) || []).length).toBe(1);
    }
  });
});
