// A realistic first fortnight of December 2026 for Easy Buy, worked out by
// hand (see the comments) and checked against every report.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, owner, seedProducts, accountId, methodId, categoryId } from './helpers/db.js';
import * as fin from '../../backend/src/finance/service.js';
import { balanceSheet, integrityCheck, profitAndLoss, trialBalance, accountBalance } from '../../backend/src/finance/reports.js';

let db;
let p;
const ids = {};

before(async () => {
  db = makeDb();
  p = seedProducts(db);
  const cash = methodId(db, 'Cash');
  const bank = methodId(db, 'Bank transfer');
  const juice = methodId(db, 'Juice');

  // 1 Dec: opening balances. Cash Rs 20,000, bank Rs 50,000,
  // 10 air fryers @ Rs 1,200 and 10 rice cookers @ Rs 1,000.
  await fin.recordOpening(db, owner, {
    date: '2026-12-01',
    balances: [
      { account: accountId(db, '1000'), debit: 2000000 },
      { account: accountId(db, '1010'), debit: 5000000 },
    ],
    stock: [
      { productId: p.fryer, qty: 10, unitCost: 120000 },
      { productId: p.cooker, qty: 10, unitCost: 100000 },
    ],
  });

  // 1 Dec: rent Rs 15,000 by bank
  await fin.recordExpense(db, owner, { key: 'exp-rent-1', date: '2026-12-01', categoryId: categoryId(db, 'Rent'), description: 'December rent', amount: 1500000, methodId: bank });
  // 2 Dec: internet Rs 1,200 cash, entered by mistake, then voided
  await fin.recordExpense(db, owner, { key: 'exp-net-1', date: '2026-12-02', categoryId: categoryId(db, 'Internet and telephone'), description: 'Fibre', amount: 120000, methodId: cash });
  const net = db.get("SELECT id FROM fin_expenses WHERE idempotency_key = 'exp-net-1'");
  await fin.voidExpense(db, owner, net.id, { date: '2026-12-02', reason: 'Entered twice' });

  // 2 Dec: supplier invoice INV-77: 10 fryers @ Rs 1,300, 20 hair dryers @ Rs 700, freight Rs 270
  // Freight shared by value: fryers +130, dryers +140 -> fryers 13,130.00, dryers 14,140.00, total 27,270.00
  ids.supplier = await fin.createSupplier(db, owner, { name: 'Winning Star Ltd' });
  await fin.recordPurchase(db, owner, {
    key: 'pur-77', supplierId: ids.supplier, invoiceNo: 'INV-77', date: '2026-12-02', extraCosts: 27000,
    lines: [
      { productId: p.fryer, description: 'Air fryer', qty: 10, unitCost: 130000 },
      { productId: p.dryer, description: 'Hair dryer', qty: 20, unitCost: 70000 },
    ],
  });
  ids.purchase = db.get("SELECT id FROM fin_purchases WHERE idempotency_key = 'pur-77'").id;
  // 3 Dec: part-payment Rs 10,000 by bank
  await fin.paySupplier(db, owner, { key: 'spay-1', supplierId: ids.supplier, purchaseId: ids.purchase, date: '2026-12-03', amount: 1000000, methodId: bank });

  // 3 Dec: Facebook ads Rs 2,500 by bank; packaging Rs 800 on credit from Pack Co
  await fin.recordExpense(db, owner, { key: 'exp-ads-1', date: '2026-12-03', categoryId: categoryId(db, 'Advertising and marketing'), description: 'Facebook ads', amount: 250000, methodId: bank });
  ids.packco = await fin.createSupplier(db, owner, { name: 'Pack Co' });
  await fin.recordExpense(db, owner, { key: 'exp-pack-1', date: '2026-12-03', categoryId: categoryId(db, 'Packaging'), description: 'Boxes', amount: 80000, paid: false, supplierId: ids.packco });

  // Sale A, 4 Dec: Asha, 2 fryers @ Rs 1,895, delivered and paid cash.
  // Fryer stock 20 worth 25,130.00 -> cost of 2 = 2,513.00
  ids.A = (await fin.createSale(db, owner, {
    key: 'sale-A-0001', date: '2026-12-04', customer: { name: 'Asha', phone: '23057000001', area: 'Curepipe' },
    lines: [{ productId: p.fryer, qty: 2 }], deliveredOn: '2026-12-04',
  })).id;
  await fin.recordCustomerPayment(db, owner, { key: 'pay-A-1', saleId: ids.A, date: '2026-12-04', amount: 379000, methodId: cash });

  // Sale B, 5 Dec: Ravi, cooker + dryer, Rs 40 order discount = Rs 3,000.
  // Rs 1,000 deposit by Juice before delivery; delivered 6 Dec; Rs 1,500 by bank 8 Dec; Rs 500 still owed.
  ids.B = (await fin.createSale(db, owner, {
    key: 'sale-B-0001', date: '2026-12-05', customer: { name: 'Ravi', phone: '23057000002' },
    lines: [{ productId: p.cooker, qty: 1 }, { productId: p.dryer, qty: 1 }], orderDiscount: 4000,
  })).id;
  await fin.recordCustomerPayment(db, owner, { key: 'pay-B-1', saleId: ids.B, date: '2026-12-05', amount: 100000, methodId: juice });
  await fin.deliverSale(db, owner, ids.B, { date: '2026-12-06' });
  await fin.recordCustomerPayment(db, owner, { key: 'pay-B-2', saleId: ids.B, date: '2026-12-08', amount: 150000, methodId: bank });

  // Sale C, 6 Dec: Kevin, 1 dryer, Rs 500 cash deposit, cancelled 7 Dec, deposit refunded
  ids.C = (await fin.createSale(db, owner, {
    key: 'sale-C-0001', date: '2026-12-06', customer: { name: 'Kevin', phone: '23057000003' },
    lines: [{ productId: p.dryer, qty: 1 }],
  })).id;
  await fin.recordCustomerPayment(db, owner, { key: 'pay-C-1', saleId: ids.C, date: '2026-12-06', amount: 50000, methodId: cash });
  await fin.cancelSale(db, owner, ids.C, { reason: 'Customer changed mind before delivery' });
  await fin.refundCustomer(db, owner, { key: 'ref-C-1', saleId: ids.C, date: '2026-12-07', amount: 50000, methodId: cash, reason: 'Order cancelled' });

  // Sale D, 9 Dec: Asha again (same WhatsApp number), 1 fryer with Rs 95 off = Rs 1,800, paid by bank.
  // Fryer stock 18 worth 22,617.00 -> cost 1,256.50. Returned unopened 10 Dec, refunded by bank.
  ids.D = (await fin.createSale(db, owner, {
    key: 'sale-D-0001', date: '2026-12-09', customer: { name: 'Asha K.', phone: '+230 5700 0001' },
    lines: [{ productId: p.fryer, qty: 1, discount: 9500 }], deliveredOn: '2026-12-09',
  })).id;
  await fin.recordCustomerPayment(db, owner, { key: 'pay-D-1', saleId: ids.D, date: '2026-12-09', amount: 180000, methodId: bank });
  const lineD = db.get('SELECT id FROM fin_sale_lines WHERE sale_id = ?', ids.D);
  await fin.returnSale(db, owner, { key: 'ret-D-1', saleId: ids.D, date: '2026-12-10', reason: 'Unopened, changed mind', lines: [{ saleLineId: lineD.id, qty: 1, condition: 'restock' }] });
  await fin.refundCustomer(db, owner, { key: 'ref-D-1', saleId: ids.D, date: '2026-12-10', amount: 180000, methodId: bank, reason: 'Return' });

  // Sale E, 11 Dec: Ravi, 2 cookers on credit. Cooker stock 9 worth 9,000.00 -> cost 2,000.00.
  // 12 Dec: one comes back broken (damaged, not restocked): Rs 1,695 credited.
  ids.E = (await fin.createSale(db, owner, {
    key: 'sale-E-0001', date: '2026-12-11', customer: { id: db.get("SELECT id FROM fin_customers WHERE phone = '23057000002'").id },
    lines: [{ productId: p.cooker, qty: 2 }], deliveredOn: '2026-12-11',
  })).id;
  const lineE = db.get('SELECT id FROM fin_sale_lines WHERE sale_id = ?', ids.E);
  await fin.returnSale(db, owner, { key: 'ret-E-1', saleId: ids.E, date: '2026-12-12', reason: 'Arrived broken', lines: [{ saleLineId: lineE.id, qty: 1, condition: 'damaged' }] });

  // 13 Dec: stock count, one hair dryer missing (stock 19 worth 13,433.00 -> 707.00)
  await fin.adjustStock(db, owner, { key: 'adj-1', productId: p.dryer, date: '2026-12-13', qtyChange: -1, reason: 'Stock count' });
  // 14 Dec: owner takes Rs 2,000 cash
  await fin.recordOwnerMoney(db, owner, { key: 'draw-1', date: '2026-12-14', kind: 'drawing', amount: 200000, accountId: accountId(db, '1000') });
});

test('trial balance balances', async () => {
  const tb = await trialBalance(db);
  assert.equal(tb.balanced, true);
  assert.equal(tb.debit, tb.credit);
});

test('profit and loss matches the hand calculation', async () => {
  const pl = await profitAndLoss(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(pl.salesRevenue, 379000 + 300000 + 180000 + 339000); // A + B + D + E
  assert.equal(pl.returns, 180000 + 169500); // D + half of E
  assert.equal(pl.netSales, 848500);
  assert.equal(pl.cogs, 251300 + 170700 + 125650 + 200000 - 125650 - 100000); // 522,000
  assert.equal(pl.grossProfit, 326500);
  const exp = Object.fromEntries(pl.operatingExpenses.map((e) => [e.code, e.amount]));
  assert.deepEqual(exp, { 5100: 100000 + 70700, 6000: 250000, 6200: 80000, 6300: 1500000 }); // internet voided -> 0
  assert.equal(pl.netProfit, 326500 - 2000700);
});

test('balance sheet balances and matches the hand calculation', async () => {
  const bs = await balanceSheet(db, { asOf: '2026-12-31' });
  const a = Object.fromEntries(bs.assets.map((x) => [x.code, x.amount]));
  assert.equal(a['1000'], 2000000 + 379000 + 50000 - 50000 - 200000); // cash
  assert.equal(a['1010'], 5000000 - 1000000 + 150000 + 180000 - 180000 - 1500000 - 250000); // bank
  assert.equal(a['1020'], 100000); // Juice
  assert.equal(a['1100'], 50000 + 169500); // Ravi owes on B and E
  assert.equal(a['1200'], 2261700 + 700000 + 1272600);
  const l = Object.fromEntries(bs.liabilities.map((x) => [x.code, x.amount]));
  assert.equal(l['2000'], 2727000 - 1000000 + 80000);
  assert.equal(l['2100'], undefined); // no deposits left
  assert.equal(bs.currentEarnings, -1674200);
  assert.equal(bs.totalAssets, 9132800);
  assert.equal(bs.balanced, true);
});

test('stock quantities and values', () => {
  const rows = Object.fromEntries(db.sqlite.prepare('SELECT id, qty_on_hand, stock_value_cents FROM products').all().map((r) => [r.id, [r.qty_on_hand, r.stock_value_cents]]));
  assert.deepEqual(rows[p.fryer], [18, 2261700]); // 10 + 10 - 2 - 1 + 1 returned
  assert.deepEqual(rows[p.cooker], [7, 700000]); // 10 - 1 - 2 (broken one not restocked)
  assert.deepEqual(rows[p.dryer], [18, 1272600]); // 20 - 1 - 1 missing (C was cancelled)
});

test('customer and supplier balances', async () => {
  const cust = (phone) => db.get('SELECT id FROM fin_customers WHERE phone = ?', phone).id;
  assert.equal(db.get('SELECT COUNT(*) AS n FROM fin_customers').n, 3, 'Asha was matched by WhatsApp number');
  assert.equal(await accountBalance(db, 'receivable', { customerId: cust('23057000001') }), 0);
  assert.equal(await accountBalance(db, 'receivable', { customerId: cust('23057000002') }), 219500);
  assert.equal(await accountBalance(db, 'customer_deposits', { customerId: cust('23057000003') }), 0);
  assert.equal(await accountBalance(db, 'payable', { supplierId: ids.supplier }), 1727000);
  assert.equal(await accountBalance(db, 'payable', { supplierId: ids.packco }), 80000);
  const B = db.get('SELECT total_cents, paid_cents, status FROM fin_sales WHERE id = ?', ids.B);
  assert.deepEqual({ ...B }, { total_cents: 300000, paid_cents: 250000, status: 'delivered' });
});

test('integrity check passes: ledger agrees with stock and sales', async () => {
  const check = await integrityCheck(db);
  assert.deepEqual(check, { ok: true, problems: [] });
});

test('a cancelled sale has no revenue and no journal entry', () => {
  const C = db.get('SELECT status, cost_cents FROM fin_sales WHERE id = ?', ids.C);
  assert.equal(C.status, 'cancelled');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM fin_journal_entries WHERE source_type = 'sale' AND source_id = ?", ids.C).n, 0);
});

test('a later purchase at a new price does not rewrite past sale costs', async () => {
  await fin.recordPurchase(db, owner, {
    key: 'pur-90', supplierId: ids.supplier, invoiceNo: 'INV-90', date: '2026-12-15',
    lines: [{ productId: p.fryer, description: 'Air fryer', qty: 2, unitCost: 150000 }],
  });
  assert.equal(db.get('SELECT cost_cents FROM fin_sale_lines WHERE sale_id = ?', ids.A).cost_cents, 251300);
  const pl = await profitAndLoss(db, { from: '2026-12-01', to: '2026-12-14' });
  assert.equal(pl.grossProfit, 326500);
  assert.equal((await integrityCheck(db)).ok, true);
});

test('the same form submitted twice is saved once', async () => {
  const again = await fin.createSale(db, owner, {
    key: 'sale-A-0001', date: '2026-12-04', customer: { name: 'Asha', phone: '23057000001' }, lines: [{ productId: p.fryer, qty: 2 }],
  });
  assert.equal(again.duplicate, true);
  const pay = await fin.recordCustomerPayment(db, owner, { key: 'pay-A-1', saleId: ids.A, date: '2026-12-04', amount: 379000, methodId: methodId(db, 'Cash') });
  assert.equal(pay.duplicate, true);
  await assert.rejects(
    fin.recordPurchase(db, owner, { key: 'pur-77-again', supplierId: ids.supplier, invoiceNo: 'INV-77', date: '2026-12-02', lines: [{ productId: p.dryer, description: 'x', qty: 1, unitCost: 1 }] }),
    /already recorded/,
  );
  assert.equal(db.get("SELECT COUNT(*) AS n FROM fin_sales WHERE idempotency_key = 'sale-A-0001'").n, 1);
});

test('rules: no delivering twice, no cancelling a delivered sale, no over-returning, no overselling', async () => {
  await assert.rejects(fin.deliverSale(db, owner, ids.A, { date: '2026-12-20' }), /already delivered/);
  await assert.rejects(fin.cancelSale(db, owner, ids.A, { reason: 'x' }), /Record a return/);
  const line = db.get('SELECT id FROM fin_sale_lines WHERE sale_id = ?', ids.D);
  await assert.rejects(
    fin.returnSale(db, owner, { key: 'ret-D-2', saleId: ids.D, date: '2026-12-20', reason: 'again', lines: [{ saleLineId: line.id, qty: 1, condition: 'restock' }] }),
    /at most 0/,
  );
  const big = await fin.createSale(db, owner, { key: 'sale-F-0001', date: '2026-12-20', customer: { name: 'Big order' }, lines: [{ productId: p.cooker, qty: 50 }] });
  await assert.rejects(fin.deliverSale(db, owner, big.id, { date: '2026-12-20' }), /Only 7 in stock/);
  await assert.rejects(
    fin.refundCustomer(db, owner, { key: 'ref-x', saleId: ids.A, date: '2026-12-20', amount: 100, methodId: methodId(db, 'Cash'), reason: 'x' }),
    /Only 0 cents/,
  );
  assert.equal((await integrityCheck(db)).ok, true);
});

test('documents are numbered per year', () => {
  const seqs = db.sqlite.prepare('SELECT seq FROM fin_sales ORDER BY id').all().map((r) => r.seq);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6]);
  const expenses = db.sqlite.prepare('SELECT year, seq FROM fin_expenses ORDER BY id').all().map((r) => `${r.year}-${r.seq}`);
  assert.deepEqual(expenses, ['2026-1', '2026-2', '2026-3', '2026-4']);
});

test('every change is in the audit log', () => {
  const actions = db.sqlite.prepare('SELECT action, entity FROM fin_audit_log').all().map((r) => `${r.action}:${r.entity}`);
  for (const a of ['opening:books', 'create:sale', 'deliver:sale', 'payment:sale', 'cancel:sale', 'refund:sale', 'return:sale', 'create:expense', 'void:expense', 'create:purchase', 'payment:supplier', 'adjust:stock']) {
    assert.ok(actions.includes(a), `missing ${a}`);
  }
  const sale = db.get("SELECT entity_id FROM fin_audit_log WHERE action = 'create' AND entity = 'sale' ORDER BY id LIMIT 1");
  assert.equal(sale.entity_id, ids.A);
});
