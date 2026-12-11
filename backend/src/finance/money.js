// Money helpers. All amounts are integer cents of MUR; nothing here uses
// floating-point money. Rounding is "half away from zero", applied once.

export class FinanceError extends Error {
  constructor(message, code = 'finance_rule') {
    super(message);
    this.code = code;
  }
}

export function assertCents(value, label = 'Amount', { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new FinanceError(`${label} must be a whole number of cents${min > 0 ? ' above zero' : ''}.`, 'invalid_amount');
  }
  return value;
}

// Integer division rounded half away from zero (exact for safe integers).
export function roundDiv(numerator, denominator) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator === 0) {
    throw new FinanceError('Invalid rounding input.', 'invalid_amount');
  }
  const sign = Math.sign(numerator) * Math.sign(denominator);
  const n = Math.abs(numerator);
  const d = Math.abs(denominator);
  const q = Math.floor(n / d);
  const r = n - q * d;
  return sign * (r * 2 >= d ? q + 1 : q);
}

export const sumCents = (values) => values.reduce((total, v) => total + v, 0);

// VAT inside or on top of an amount. rateBp is basis points (1500 = 15%).
//  inclusive: amount already contains VAT -> { net, tax } with net + tax = amount
//  exclusive: VAT is added on top        -> { net: amount, tax }
//  none:      no VAT                      -> { net: amount, tax: 0 }
export function splitTax(amount, rateBp, mode) {
  assertCents(amount);
  if (mode === 'none' || rateBp === 0) return { net: amount, tax: 0 };
  if (!Number.isInteger(rateBp) || rateBp < 0 || rateBp > 10000) throw new FinanceError('Invalid VAT rate.');
  if (mode === 'inclusive') {
    const tax = roundDiv(amount * rateBp, 10000 + rateBp);
    return { net: amount - tax, tax };
  }
  if (mode === 'exclusive') return { net: amount, tax: roundDiv(amount * rateBp, 10000) };
  throw new FinanceError(`Unknown VAT mode "${mode}".`);
}

// Shares `total` across `weights` in proportion, largest remainder first, so the
// parts always add up to exactly `total`. Weights of 0 get 0.
export function allocate(total, weights) {
  assertCents(total);
  const weightSum = sumCents(weights);
  if (weightSum === 0) {
    if (total === 0) return weights.map(() => 0);
    throw new FinanceError('Nothing to share the amount across.');
  }
  const parts = weights.map((w) => Math.floor((total * w) / weightSum));
  let left = total - sumCents(parts);
  const order = weights
    .map((w, i) => ({ i, rem: (total * w) % weightSum }))
    .sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; left > 0; k = (k + 1) % order.length) {
    if (weights[order[k].i] > 0) {
      parts[order[k].i] += 1;
      left -= 1;
    }
  }
  return parts;
}

// "Rs 1,895.00" style, for messages only (the UI has its own formatter)
export const formatRs = (cents) => {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}Rs ${Math.floor(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
};

// Dates are 'YYYY-MM-DD' (Mauritius time)
export function assertDate(value, label = 'Date') {
  const valid = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!valid) throw new FinanceError(`${label} must be a valid date (YYYY-MM-DD).`, 'invalid_date');
  return value;
}

// Today's date in Mauritius (UTC+4, no daylight saving)
export const todayMu = (now = new Date()) => new Date(now.getTime() + 4 * 3600 * 1000).toISOString().slice(0, 10);
