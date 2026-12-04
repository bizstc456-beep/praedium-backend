const { receiptNumberFor, formatCentsCAD, generateReceipt, buildRentReceiptEmail } = require('../lib/receipts');

describe('receiptNumberFor', () => {
  test('UUID ids give a short, stable, upper-case number', () => {
    expect(receiptNumberFor('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90')).toBe('R-3F2A9C1E');
    expect(receiptNumberFor('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90')).toBe(receiptNumberFor('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90'));
  });
  test('numeric ids are zero-padded', () => {
    expect(receiptNumberFor(42)).toBe('R-000042');
  });
});

describe('formatCentsCAD', () => {
  test('cents become dollars in each language', () => {
    expect(formatCentsCAD(140000, 'en')).toBe('$1,400.00');
    expect(formatCentsCAD(140000, 'fr').replace(/\s/g, ' ')).toBe('1 400,00 $');
  });
});

describe('buildRentReceiptEmail', () => {
  const receipt = generateReceipt(
    { id: '3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90', amount: 125000, payment_date: '2026-12-01', payment_method: 'e-transfer' },
    { tenantName: 'Marie <Tremblay>', landlordName: 'Felix', address: '12 rue Principale', unitLabel: '2' }
  );

  test('English receipt shows the amount, number and method', () => {
    const { subject, html } = buildRentReceiptEmail('en', receipt);
    expect(subject).toBe('Rent receipt R-3F2A9C1E - $1,250.00');
    expect(html).toContain('Interac e-Transfer');
    expect(html).toContain('December 1, 2026');
    expect(html).toContain('Received by');
  });

  test('French receipt is fully in French', () => {
    const { subject, html } = buildRentReceiptEmail('fr', receipt);
    expect(subject).toMatch(/^Reçu de loyer R-3F2A9C1E/);
    expect(html).toContain('Virement Interac');
    expect(html).toContain('1 décembre 2026');
  });

  test('tenant names are escaped in the HTML', () => {
    const { html } = buildRentReceiptEmail('en', receipt);
    expect(html).toContain('Marie &lt;Tremblay&gt;');
    expect(html).not.toContain('<Tremblay>');
  });
});

describe('unit label on the receipt', () => {
  const make = (unitLabel) => generateReceipt({ id: 'abc', amount: 100, payment_date: '2026-12-01' }, { tenantName: 'A', address: '1 rue X', unitLabel });
  test('a label that already says Unit is not doubled', () => {
    expect(buildRentReceiptEmail('en', make('Unit 1')).html).toContain('1 rue X · Unit 1');
    expect(buildRentReceiptEmail('en', make('Unit 1')).html).not.toContain('Unit Unit');
  });
  test('a bare number gets the unit word in each language', () => {
    expect(buildRentReceiptEmail('en', make('3')).html).toContain('1 rue X · Unit 3');
    expect(buildRentReceiptEmail('fr', make('3')).html).toContain('1 rue X · Logement 3');
  });
});
