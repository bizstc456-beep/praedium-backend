// Tenant payment patterns, computed from the payments recorded in Praedium.
// Pure functions (no database, no AI) so the numbers are predictable and
// tested; the AI only puts them into words afterwards.

const DAY = 86400000;
// Rent recorded up to 2 days after the due date still counts as on time:
// landlords often mark an e-transfer the day after it lands.
const GRACE_DAYS = 2;

function parseDay(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

function dueDateFor(year, month, dueDay) {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(dueDay, last));
}

// payments: [{ payment_date | created_at, amount (cents), status }]
// Each due date is matched with the first unused payment between 15 days
// before it and 25 days after it. A due date with no payment counts as
// unpaid once it's more than 5 days past.
function analyzePayments({ payments = [], rentAmount = 0, rentDueDay = null, leaseStart = null, today = new Date() }) {
  const todayMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const startMs = parseDay(leaseStart);
  const dueDay = Number(rentDueDay) || (startMs ? new Date(startMs).getUTCDate() : 1);

  const paid = payments
    .filter((p) => !p.status || p.status === 'paid')
    .map((p) => ({ day: parseDay(p.payment_date || p.created_at), amount: Number(p.amount) || 0 }))
    .filter((p) => p.day !== null)
    .sort((a, b) => a.day - b.day);
  const used = new Set();

  const months = [];
  const now = new Date(todayMs);
  for (let i = 11; i >= 0; i -= 1) {
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth() - i;
    const due = dueDateFor(new Date(Date.UTC(y, m, 1)).getUTCFullYear(), new Date(Date.UTC(y, m, 1)).getUTCMonth(), dueDay);
    if (due > todayMs) continue;
    if (startMs && due < startMs) continue;
    const from = due - 15 * DAY;
    const to = due + 25 * DAY;
    let first = null;
    let total = 0;
    paid.forEach((p, idx) => {
      if (used.has(idx) || p.day < from || p.day >= to) return;
      used.add(idx);
      total += p.amount;
      if (first === null) first = p.day;
    });
    if (first === null) {
      if (todayMs - due > 5 * DAY) months.push({ due, status: 'unpaid', daysLate: null });
      continue;
    }
    const daysLate = Math.max(0, Math.round((first - due) / DAY));
    const partial = rentAmount > 0 && total < rentAmount * 0.95;
    months.push({ due, status: daysLate <= GRACE_DAYS ? 'on_time' : 'late', daysLate, partial });
  }

  const count = (s) => months.filter((x) => x.status === s).length;
  const onTime = count('on_time');
  const late = count('late');
  const unpaid = count('unpaid');
  const partial = months.filter((x) => x.partial).length;
  const lateDays = months.filter((x) => x.status === 'late').map((x) => x.daysLate);
  const avgDaysLate = lateDays.length ? Math.round((lateDays.reduce((a, b) => a + b, 0) / lateDays.length) * 10) / 10 : 0;

  const badness = (list) => list.filter((x) => x.status !== 'on_time').length;
  let trend = 'stable';
  if (months.length >= 4) {
    const recent = months.slice(-3);
    const previous = months.slice(-6, -3);
    if (previous.length) {
      const diff = badness(recent) - badness(previous);
      if (diff >= 2) trend = 'worsening';
      else if (diff <= -2) trend = 'improving';
    }
  }

  let label = 'insufficient';
  if (months.length >= 2) {
    const rate = onTime / months.length;
    if (unpaid > 0 || rate < 0.7) label = 'often_late';
    else if (rate >= 0.9) label = 'reliable';
    else label = 'mostly_on_time';
  }

  return {
    months_considered: months.length,
    on_time: onTime,
    late,
    unpaid,
    partial,
    avg_days_late: avgDaysLate,
    trend,
    label,
    due_day: dueDay,
    recent: months.slice(-6).map((x) => ({
      due: new Date(x.due).toISOString().slice(0, 10),
      status: x.status,
      days_late: x.daysLate,
      partial: !!x.partial,
    })),
  };
}

// Pulls the first JSON object out of a model reply (which may wrap it in
// prose or a ```json fence).
function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('No JSON object in the AI reply');
  return JSON.parse(s.slice(start, end + 1));
}

module.exports = { analyzePayments, extractJson, parseDay };
