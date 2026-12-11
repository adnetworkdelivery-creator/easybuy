import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, roundDiv, splitTax } from '../../backend/src/finance/money.js';
import { computeSale, costOut, landedCosts, stockIn } from '../../backend/src/finance/calc.js';

test('roundDiv rounds half away from zero', () => {
  assert.equal(roundDiv(5, 2), 3);
  assert.equal(roundDiv(4, 3), 1);
  assert.equal(roundDiv(-5, 2), -3);
  assert.equal(roundDiv(149, 100), 1);
  assert.equal(roundDiv(150, 100), 2);
});

test('VAT inclusive and exclusive at 15%', () => {
  assert.deepEqual(splitTax(115000, 1500, 'inclusive'), { net: 100000, tax: 15000 });
  assert.deepEqual(splitTax(100000, 1500, 'exclusive'), { net: 100000, tax: 15000 });
  assert.deepEqual(splitTax(189500, 1500, 'none'), { net: 189500, tax: 0 });
  // Rs 18.95 incl. VAT: tax 2.47, net 16.48 -> parts always add back up
  const s = splitTax(1895, 1500, 'inclusive');
  assert.equal(s.net + s.tax, 1895);
});

test('allocate shares an amount exactly', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocate(1000, [500, 0, 1500]), [250, 0, 750]);
  assert.equal(allocate(999, [3, 7, 11]).reduce((a, b) => a + b), 999);
});

test('sale totals without VAT: revenue is net of discounts, delivery separate', () => {
  const t = computeSale(
    [
      { qty: 2, unit_price_cents: 189500, discount_cents: 10000 },
      { qty: 1, unit_price_cents: 134500 },
    ],
    { orderDiscount: 5000, delivery: 15000 },
  );
  assert.equal(t.gross, 513500);
  assert.equal(t.lineDiscount, 10000);
  assert.equal(t.total, 513500 - 10000 - 5000 + 15000);
  assert.equal(t.revenue, 513500 - 15000);
  assert.equal(t.deliveryRevenue, 15000);
  assert.equal(t.tax, 0);
  assert.equal(t.revenue + t.deliveryRevenue + t.tax, t.total);
});

test('sale totals with VAT inclusive keep the customer price unchanged', () => {
  const t = computeSale([{ qty: 1, unit_price_cents: 115000 }], { taxMode: 'inclusive', rateBp: 1500 });
  assert.equal(t.total, 115000);
  assert.equal(t.tax, 15000);
  assert.equal(t.revenue, 100000);
});

test('sale totals with VAT exclusive add VAT on top; exempt lines carry none', () => {
  const t = computeSale(
    [{ qty: 1, unit_price_cents: 100000 }, { qty: 1, unit_price_cents: 50000, tax_class: 'exempt' }],
    { taxMode: 'exclusive', rateBp: 1500 },
  );
  assert.equal(t.tax, 15000);
  assert.equal(t.total, 165000);
});

test('bad sales are refused', () => {
  assert.throws(() => computeSale([]), /at least one/);
  assert.throws(() => computeSale([{ qty: 0, unit_price_cents: 100 }]), /Quantity/);
  assert.throws(() => computeSale([{ qty: 1, unit_price_cents: 100, discount_cents: 101 }]), /discount/);
  assert.throws(() => computeSale([{ qty: 1, unit_price_cents: 100 }], { orderDiscount: 101 }), /discount/);
  assert.throws(() => computeSale([{ qty: 1, unit_price_cents: 10.5 }]), /whole number/);
});

test('weighted average cost: purchases average, sales take cost out, last unit clears value', () => {
  let s = { qty: 0, value: 0 };
  s = stockIn(s, 10, 100000); // 10 @ Rs 100
  s = stockIn(s, 5, 65000); // 5 @ Rs 130 -> average Rs 110
  assert.deepEqual(s, { qty: 15, value: 165000 });
  const c1 = costOut(s, 3);
  assert.equal(c1, 33000);
  s = { qty: 12, value: 132000 };
  // Awkward split: 7 units of 3 worth 1000 -> rounding settles on the last unit
  let t = { qty: 3, value: 1000 };
  const a = costOut(t, 1); t = { qty: 2, value: 1000 - a };
  const b = costOut(t, 1); t = { qty: 1, value: t.value - b };
  const c = costOut(t, 1);
  assert.equal(a + b + c, 1000);
  assert.throws(() => costOut({ qty: 2, value: 100 }, 3), /Only 2 in stock/);
});

test('landed cost shares freight across stock lines by value', () => {
  const l = landedCosts([
    { qty: 10, unit_cost_cents: 100000, product_id: 1 },
    { qty: 10, unit_cost_cents: 50000, product_id: 2 },
    { qty: 1, unit_cost_cents: 20000, product_id: null },
  ], 30000);
  assert.deepEqual(l.lines, [1000000 + 20000, 500000 + 10000, 20000]);
  assert.equal(l.goods, 1520000);
});
