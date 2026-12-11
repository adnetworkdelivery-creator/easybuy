// Document maths: sale totals, VAT, landed cost, weighted average stock cost.
// Pure functions, fully unit-tested.

import { FinanceError, allocate, assertCents, roundDiv, splitTax, sumCents } from './money.js';

const TAXABLE = new Set(['standard']);

// lines: [{ qty, unit_price_cents, discount_cents, tax_class }]
// opts:  { orderDiscount, delivery, taxMode: 'none'|'inclusive'|'exclusive', rateBp }
// Revenue is recorded net of discounts (IFRS 15); the discounts stay visible on the sale.
export function computeSale(lines, { orderDiscount = 0, delivery = 0, taxMode = 'none', rateBp = 0 } = {}) {
  if (!Array.isArray(lines) || lines.length === 0) throw new FinanceError('A sale needs at least one product line.');
  assertCents(orderDiscount, 'Order discount');
  assertCents(delivery, 'Delivery charge');
  const mode = rateBp === 0 ? 'none' : taxMode;

  const gross = lines.map((l) => {
    if (!Number.isSafeInteger(l.qty) || l.qty < 1) throw new FinanceError('Quantity must be at least 1.');
    assertCents(l.unit_price_cents, 'Selling price');
    assertCents(l.discount_cents ?? 0, 'Line discount');
    return l.qty * l.unit_price_cents;
  });
  const afterLineDiscount = lines.map((l, i) => {
    const value = gross[i] - (l.discount_cents ?? 0);
    if (value < 0) throw new FinanceError('A line discount cannot be more than the line value.');
    return value;
  });
  const goodsAfterLineDiscount = sumCents(afterLineDiscount);
  if (orderDiscount > goodsAfterLineDiscount) throw new FinanceError('The order discount cannot be more than the goods value.');
  const orderShares = allocate(orderDiscount, afterLineDiscount);

  const lineResults = lines.map((l, i) => {
    const amount = afterLineDiscount[i] - orderShares[i]; // what the customer pays for this line (before VAT if exclusive)
    const taxable = TAXABLE.has(l.tax_class ?? 'standard');
    const { net, tax } = taxable ? splitTax(amount, rateBp, mode) : { net: amount, tax: 0 };
    return { gross: gross[i], lineDiscount: l.discount_cents ?? 0, orderDiscount: orderShares[i], amount, revenue: net, tax };
  });
  const deliverySplit = splitTax(delivery, rateBp, mode);

  const tax = sumCents(lineResults.map((r) => r.tax)) + deliverySplit.tax;
  const payable = sumCents(lineResults.map((r) => r.amount)) + delivery;
  const total = mode === 'exclusive' ? payable + tax : payable;
  const revenue = sumCents(lineResults.map((r) => r.revenue));
  const deliveryRevenue = deliverySplit.net;
  if (revenue + deliveryRevenue + tax !== total) throw new FinanceError('Internal error: sale does not add up.');

  return {
    lines: lineResults,
    gross: sumCents(gross),
    lineDiscount: sumCents(lineResults.map((r) => r.lineDiscount)),
    orderDiscount,
    delivery,
    tax,
    total,
    revenue,
    deliveryRevenue,
    taxMode: mode,
    rateBp: mode === 'none' ? 0 : rateBp,
  };
}

// ---------------------------------------------------------------------------
// Stock valued at moving weighted average.
// state: { qty, value } (qty_on_hand, stock_value_cents)
// ---------------------------------------------------------------------------
export function stockIn(state, qty, value) {
  if (!Number.isSafeInteger(qty) || qty < 1) throw new FinanceError('Quantity in must be at least 1.');
  assertCents(value, 'Stock value');
  return { qty: state.qty + qty, value: state.value + value };
}

// Cost of taking `qty` units out. The last unit takes all remaining value,
// so stock value never drifts from the Inventory account by rounding.
export function costOut(state, qty, { allowNegative = false } = {}) {
  if (!Number.isSafeInteger(qty) || qty < 1) throw new FinanceError('Quantity out must be at least 1.');
  if (qty > state.qty) {
    if (!allowNegative) throw new FinanceError(`Only ${Math.max(state.qty, 0)} in stock.`, 'insufficient_stock');
    if (state.qty <= 0) throw new FinanceError('No stock and no known cost for this product.', 'insufficient_stock');
    // Selling more than recorded: cost the extra units at the current average
    return roundDiv(state.value * qty, state.qty);
  }
  if (qty === state.qty) return state.value;
  return roundDiv(state.value * qty, state.qty);
}

export const averageCost = (state) => (state.qty > 0 ? roundDiv(state.value, state.qty) : 0);

// Purchase lines: shares freight/customs across the stock lines by value.
// lines: [{ qty, unit_cost_cents, product_id|null }]
export function landedCosts(lines, extraCosts = 0) {
  assertCents(extraCosts, 'Extra costs');
  const base = lines.map((l) => {
    if (!Number.isSafeInteger(l.qty) || l.qty < 1) throw new FinanceError('Quantity must be at least 1.');
    assertCents(l.unit_cost_cents, 'Unit cost');
    return l.qty * l.unit_cost_cents;
  });
  const stockWeights = lines.map((l, i) => (l.product_id ? base[i] : 0));
  const shares = sumCents(stockWeights) > 0 ? allocate(extraCosts, stockWeights) : allocate(extraCosts, base);
  return { goods: sumCents(base), lines: base.map((b, i) => b + shares[i]) };
}
