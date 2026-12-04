const { analyzePayments, extractJson, parseDay } = require('../lib/paymentAnalysis');

const TODAY = new Date(Date.UTC(2026, 11, 4)); // Dec 4, 2026
const pay = (date, amount = 150000) => ({ payment_date: date, amount, status: 'paid' });

// Twelve due dates on the 1st, Jan..Dec 2026.
const months = ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'];

describe('analyzePayments', () => {
  test('a tenant who always pays on the 1st is reliable', () => {
    const payments = months.map((m) => pay(`2026-${m}-01`));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.months_considered).toBe(12);
    expect(r.on_time).toBe(12);
    expect(r.late).toBe(0);
    expect(r.label).toBe('reliable');
    expect(r.trend).toBe('stable');
  });

  test('paying within the 2-day grace still counts as on time', () => {
    const payments = months.map((m) => pay(`2026-${m}-03`));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.on_time).toBe(12);
  });

  test('late payments are counted with the average days late', () => {
    const payments = months.map((m, i) => pay(i % 2 ? `2026-${m}-11` : `2026-${m}-01`));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.late).toBe(6);
    expect(r.avg_days_late).toBe(10);
    expect(r.label).toBe('often_late');
  });

  test('a missing month past 5 days is unpaid; the current month is not judged yet', () => {
    const payments = months.slice(0, 10).map((m) => pay(`2026-${m}-01`));
    // Nov has no payment (unpaid); Dec 1 is only 3 days ago (skipped).
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.unpaid).toBe(1);
    expect(r.months_considered).toBe(11);
    expect(r.label).toBe('often_late');
  });

  test('lease start limits the months considered', () => {
    const payments = [pay('2026-10-01'), pay('2026-11-01'), pay('2026-12-01')];
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, leaseStart: '2026-10-01', today: TODAY });
    expect(r.months_considered).toBe(3);
    expect(r.label).toBe('reliable');
  });

  test('one month of history is not enough to judge', () => {
    const r = analyzePayments({ payments: [pay('2026-12-01')], rentAmount: 150000, rentDueDay: 1, leaseStart: '2026-12-01', today: TODAY });
    expect(r.label).toBe('insufficient');
  });

  test('partial payments are flagged', () => {
    const payments = months.map((m) => pay(`2026-${m}-01`, m === '06' ? 100000 : 150000));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.partial).toBe(1);
  });

  test('a worsening trend is detected', () => {
    const payments = months.map((m, i) => pay(i >= 9 ? `2026-${m}-15` : `2026-${m}-01`));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.trend).toBe('worsening');
  });

  test('due day falls back to the lease start day, and to the last day of short months', () => {
    const r = analyzePayments({ payments: [pay('2026-02-28')], rentAmount: 150000, leaseStart: '2026-01-31', today: TODAY });
    expect(r.due_day).toBe(31);
    expect(r.recent.length).toBeGreaterThan(0);
  });

  test('ignores payments that are not paid', () => {
    const payments = months.map((m) => ({ payment_date: `2026-${m}-01`, amount: 150000, status: 'failed' }));
    const r = analyzePayments({ payments, rentAmount: 150000, rentDueDay: 1, today: TODAY });
    expect(r.on_time).toBe(0);
    expect(r.unpaid).toBe(11);
  });
});

describe('extractJson', () => {
  test('reads a fenced JSON reply', () => {
    expect(extractJson('Here it is:\n```json\n{"amount": 12.5, "vendor": "RONA"}\n```')).toEqual({ amount: 12.5, vendor: 'RONA' });
  });
  test('throws when there is no JSON', () => {
    expect(() => extractJson('sorry, I cannot read this')).toThrow();
  });
});

describe('parseDay', () => {
  test('parses date strings and timestamps without shifting the day', () => {
    expect(new Date(parseDay('2026-03-01')).toISOString().slice(0, 10)).toBe('2026-03-01');
    expect(new Date(parseDay('2026-03-01T23:30:00Z')).toISOString().slice(0, 10)).toBe('2026-03-01');
    expect(parseDay(null)).toBeNull();
  });
});
