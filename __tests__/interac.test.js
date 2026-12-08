const { parseAmount, parseInteracEmail, parseGmailForwardingConfirmation, nameScore, matchTenant } = require('../lib/interac');

describe('parseAmount', () => {
  test.each([
    ['1,300.00', 130000], ['1300.00', 130000], ['1 300,00', 130000], ['1 300,00 $', 130000], ['$950', 95000], ['12,50', 1250],
  ])('%s', (raw, cents) => expect(parseAmount(raw)).toBe(cents));
});

describe('parseInteracEmail', () => {
  test('English autodeposit notification', () => {
    const r = parseInteracEmail({
      from: 'Interac e-Transfer <notify@payments.interac.ca>',
      subject: 'INTERAC e-Transfer: MARIE ROY sent you money.',
      text: 'Hi FELIX,\n\nMARIE ROY sent you $1,300.00 (CAD) and the money has been automatically deposited into your bank account at Desjardins.\n\nMessage:\nRent December apt 2\n\nReference Number: CA1MkPq7Xz9w\n',
    });
    expect(r).toMatchObject({ sender: 'MARIE ROY', amount: 130000, reference: 'CA1MkPq7Xz9w', message: 'Rent December apt 2', deposited: true, lang: 'en', fromInterac: true });
  });

  test('French notification, forwarded by Gmail, in HTML', () => {
    const r = parseInteracEmail({
      from: 'notify@payments.interac.ca',
      subject: 'Tr : Virement INTERAC : Marc-Antoine Gauthier vous a envoyé des fonds.',
      html: '<div>---------- Forwarded message ---------</div><p>Bonjour Felix,</p><p>Marc-Antoine Gauthier vous a envoyé 1&nbsp;289,00&nbsp;$ (CAD) et les fonds ont été déposés automatiquement dans votre compte.</p><p>Message : loyer janvier</p><p>Numéro de référence : CA7TyHu2Lm3n</p>',
    });
    expect(r).toMatchObject({ sender: 'Marc-Antoine Gauthier', amount: 128900, reference: 'CA7TyHu2Lm3n', deposited: true, lang: 'fr' });
  });

  test('a transfer waiting to be deposited is still read, flagged as not deposited', () => {
    const r = parseInteracEmail({
      from: 'notify@payments.interac.ca',
      subject: 'INTERAC e-Transfer: John Smith sent you money.',
      text: 'Hi Felix, John Smith sent you $950.00 (CAD). To deposit your money, click here. Reference Number: CA9a8b7c6d5e',
    });
    expect(r).toMatchObject({ sender: 'John Smith', amount: 95000, deposited: false });
  });

  test('money requests and unrelated emails are ignored', () => {
    expect(parseInteracEmail({ subject: 'INTERAC e-Transfer: John Smith requested money', text: 'John Smith has requested $50.00' })).toBeNull();
    expect(parseInteracEmail({ subject: 'Your order has shipped', text: 'Total $40.00' })).toBeNull();
  });

  test('a spoofed sender address is not marked as from Interac', () => {
    const r = parseInteracEmail({ from: 'scam@example.com', subject: 'INTERAC e-Transfer: Bob sent you money.', text: 'Bob sent you $1,000.00 (CAD).' });
    expect(r.fromInterac).toBe(false);
  });
});

describe('parseGmailForwardingConfirmation', () => {
  test('reads the code and link', () => {
    const r = parseGmailForwardingConfirmation({
      from: 'Gmail Team <forwarding-noreply@google.com>',
      subject: '(#123456789) Gmail Forwarding Confirmation - Receive Mail from felix@gmail.com',
      text: 'felix@gmail.com has requested to automatically forward mail.\nhttps://mail-settings.google.com/mail/vf-abc123-def\nConfirmation code: 123456789',
    });
    expect(r).toEqual({ code: '123456789', link: 'https://mail-settings.google.com/mail/vf-abc123-def', forwardingFrom: 'felix@gmail.com' });
  });
});

describe('matching', () => {
  const tenants = [
    { id: 'a', name: 'Marie Roy', rent_amount: 130000, etransfer_senders: [] },
    { id: 'b', name: 'Marc-Antoine Gauthier', rent_amount: 128900, etransfer_senders: ['SOPHIE LEMIEUX'] },
    { id: 'c', name: 'Jean Roy', rent_amount: 95000, etransfer_senders: [] },
  ];
  test('name scores', () => {
    expect(nameScore('MARIE ROY', 'Marie Roy')).toBe(1);
    expect(nameScore('M ROY', 'Marie Roy')).toBe(0.9);
    expect(nameScore('Marc Antoine Gauthier', 'Marc-Antoine Gauthier')).toBe(1);
    expect(nameScore('Bob Smith', 'Marie Roy')).toBe(0);
  });
  test('name + rent amount is recorded automatically', () => {
    expect(matchTenant({ sender: 'MARIE ROY', amount: 130000 }, tenants)).toMatchObject({ tenantId: 'a', confidence: 'high' });
  });
  test('a remembered sender (someone paying for the tenant) is recorded automatically', () => {
    expect(matchTenant({ sender: 'Sophie Lemieux', amount: 50000 }, tenants)).toMatchObject({ tenantId: 'b', confidence: 'high', reason: 'known_sender' });
  });
  test('right name, unusual amount goes to review with a suggestion', () => {
    expect(matchTenant({ sender: 'Marie Roy', amount: 65000 }, tenants)).toMatchObject({ tenantId: 'a', confidence: 'low' });
  });
  test('only the amount matches: suggestion, never automatic', () => {
    expect(matchTenant({ sender: 'Pierre Tremblay', amount: 95000 }, tenants)).toMatchObject({ tenantId: 'c', confidence: 'low', reason: 'amount_only' });
  });
  test('unknown sender and amount: no match', () => {
    expect(matchTenant({ sender: 'Pierre Tremblay', amount: 12345 }, tenants)).toMatchObject({ tenantId: null, confidence: 'none' });
  });
  test('shared last name only is not enough to pick a tenant automatically', () => {
    expect(matchTenant({ sender: 'Luc Roy', amount: 70000 }, tenants).confidence).not.toBe('high');
  });
});

describe('hand-forwarded copies', () => {
  test('quoting Interac in the body does not make an email "from Interac"', () => {
    const r = parseInteracEmail({
      from: 'Felix <felix@gmail.com>',
      subject: 'Fwd: INTERAC e-Transfer: MARIE ROY sent you money.',
      text: '---------- Forwarded message ---------\nFrom: Interac e-Transfer <notify@payments.interac.ca>\n\nMARIE ROY sent you $1,300.00 (CAD) and the money has been automatically deposited.',
    });
    expect(r.amount).toBe(130000);
    expect(r.fromInterac).toBe(false);
  });
});

describe('Gmail confirmation with a link only', () => {
  test('reads the link from the HTML', () => {
    const r = parseGmailForwardingConfirmation({
      from: 'forwarding-noreply@google.com',
      subject: '(Gmail Forwarding Confirmation - Receive Mail from polostc450@gmail.com)',
      text: 'please click the link below:\n\nhttps://mail-settings.google.com/mail/vf-%5BANGjdJ_zpHTo-\nrfkVXkN9WbXDnlQi7Qb99w-DIE-erXc8zXO7NtItjnz7YfuUh8\n',
      html: '<a href="https://mail-settings.google.com/mail/vf-%5BANGjdJ_zpHTo-rfkVXkN9WbXDnlQi7Qb99w-DIE-erXc8zXO7NtItjnz7YfuUh8">https://mail-settings...</a>',
    });
    expect(r.code).toBeNull();
    expect(r.link).toBe('https://mail-settings.google.com/mail/vf-%5BANGjdJ_zpHTo-rfkVXkN9WbXDnlQi7Qb99w-DIE-erXc8zXO7NtItjnz7YfuUh8');
  });
  test('rejoins a link wrapped over two lines in plain text', () => {
    const r = parseGmailForwardingConfirmation({
      from: 'forwarding-noreply@google.com',
      subject: '(Gmail Forwarding Confirmation - Receive Mail from polostc450@gmail.com)',
      text: 'confirm:\n\nhttps://mail-settings.google.com/mail/vf-%5BANGjdJ_zpHTo-\nrfkVXkN9WbXDnlQi7Qb99w-DIE\n\nThanks',
    });
    expect(r.link).toBe('https://mail-settings.google.com/mail/vf-%5BANGjdJ_zpHTo-rfkVXkN9WbXDnlQi7Qb99w-DIE');
  });
});
