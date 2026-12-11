import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeDb, owner, seedProducts, accountId, methodId } from './helpers/db.js';
import { entryStatements, loadAccounts, reversalEntry, normaliseEntry } from '../../backend/src/finance/ledger.js';
import * as fin from '../../backend/src/finance/service.js';
import { integrityCheck, profitAndLoss, trialBalance, accountBalance } from '../../backend/src/finance/reports.js';

const entry = (over = {}) => ({
  date: '2026-12-01', description: 'Test', sourceType: 'manual', key: 'manual:1', createdBy: 'owner',
  lines: [{ account: 'cash', debit: 1000 }, { account: 'capital', credit: 1000 }],
  ...over,
});

test('unbalanced entries are refused before reaching the database', async () => {
  const db = makeDb();
  const accounts = await loadAccounts(db);
  assert.throws(() => normaliseEntry(accounts, entry({ lines: [{ account: 'cash', debit: 1000 }, { account: 'capital', credit: 999 }] })), /must be equal/);
  assert.throws(() => normaliseEntry(accounts, entry({ lines: [{ account: 'cash', debit: 1000, credit: 1000 }] })), /not both/);
  assert.throws(() => normaliseEntry(accounts, entry({ lines: [{ account: 'cash', debit: 10.5 }, { account: 'capital', credit: 10.5 }] })), /whole number/);
  assert.throws(() => normaliseEntry(accounts, entry({ lines: [{ account: 'nope', debit: 1 }, { account: 'capital', credit: 1 }] })), /Unknown account/);
});

test('the database itself rejects an unbalanced entry and rolls back everything', async () => {
  const db = makeDb();
  const accounts = await loadAccounts(db);
  const { statements } = entryStatements(accounts, entry());
  // Tamper with the credit line after validation, as a bug might
  const credit = statements.find((s) => s.sql.includes('fin_journal_lines') && s.params[4] === 1000);
  credit.params[4] = 900;
  await assert.rejects(db.batch(statements), /NOT NULL/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM fin_journal_entries').n, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM fin_journal_lines').n, 0);
});

test('the same event cannot be posted twice', async () => {
  const db = makeDb();
  const accounts = await loadAccounts(db);
  await db.batch(entryStatements(accounts, entry()).statements);
  await assert.rejects(db.batch(entryStatements(accounts, entry()).statements), /UNIQUE/);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM fin_journal_entries').n, 1);
});

test('closed periods refuse new entries (in the app and in the database)', async () => {
  const db = makeDb();
  const accounts = await loadAccounts(db);
  db.run("INSERT INTO settings (key, value) VALUES ('fin_locked_through', '2026-11-30') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
  await assert.rejects(db.batch(entryStatements(accounts, entry({ date: '2026-11-30' })).statements), /NOT NULL/);
  await db.batch(entryStatements(accounts, entry({ date: '2026-12-01' })).statements);
  await assert.rejects(
    fin.recordOwnerMoney(db, owner, { key: 'x', date: '2026-11-15', kind: 'contribution', amount: 100, accountId: accountId(db, '1000') }),
    /closed up to 2026-11-30/,
  );
});

test('a reversal mirrors the original, and an entry can only be reversed once', async () => {
  const db = makeDb();
  const accounts = await loadAccounts(db);
  await db.batch(entryStatements(accounts, entry()).statements);
  const original = db.get('SELECT * FROM fin_journal_entries');
  original.lines = db.sqlite.prepare('SELECT * FROM fin_journal_lines WHERE entry_id = ?').all(original.id);
  const rev = reversalEntry(original, { date: '2026-12-02', key: 'reverse:1', createdBy: 'owner', reason: 'Typo' });
  await db.batch(entryStatements(accounts, rev).statements);
  assert.equal(await accountBalance(db, 'cash'), 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM fin_journal_entries').n, 2, 'the original stays visible');
  const again = reversalEntry(original, { date: '2026-12-03', key: 'reverse:1b', createdBy: 'owner', reason: 'Again' });
  await assert.rejects(db.batch(entryStatements(accounts, again).statements), /UNIQUE/);
  assert.throws(() => reversalEntry(original, { date: '2026-12-03', key: 'r', createdBy: 'owner', reason: ' ' }), /reason/);
});

test('two people editing the same stock at once: the second save fails cleanly', async () => {
  const db = makeDb();
  const p = seedProducts(db);
  await fin.recordOpening(db, owner, { date: '2026-12-01', stock: [{ productId: p.fryer, qty: 5, unitCost: 100000 }] });
  const s1 = await fin.createSale(db, owner, { key: 'race-sale-1', date: '2026-12-02', customer: { name: 'A' }, lines: [{ productId: p.fryer, qty: 1 }] });
  // Simulate another device changing the stock between our read and our write
  const realBatch = db.batch;
  db.batch = async (statements) => {
    db.run('UPDATE products SET qty_on_hand = qty_on_hand - 1, stock_value_cents = stock_value_cents - 100000 WHERE id = ?', p.fryer);
    db.batch = realBatch;
    return realBatch(statements);
  };
  await assert.rejects(fin.deliverSale(db, owner, s1.id, { date: '2026-12-02' }), /NOT NULL/);
  assert.equal(db.get('SELECT status FROM fin_sales WHERE id = ?', s1.id).status, 'confirmed', 'nothing half-saved');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM fin_journal_entries WHERE source_type = 'sale'").n, 0);
});

test('VAT registered, prices include 15% VAT: VAT is split out of revenue and tracked', async () => {
  const db = makeDb();
  const p = seedProducts(db);
  db.run("UPDATE settings SET value = '1' WHERE key = 'vat_registered'");
  await fin.recordOpening(db, owner, { date: '2026-12-01', stock: [{ productId: p.fryer, qty: 5, unitCost: 100000 }] });
  const s = await fin.createSale(db, owner, {
    key: 'vat-sale-1', date: '2026-12-02', customer: { name: 'VAT customer' },
    lines: [{ productId: p.fryer, qty: 1, unitPrice: 115000 }], deliveredOn: '2026-12-02',
  });
  await fin.recordCustomerPayment(db, owner, { key: 'vat-pay-1', saleId: s.id, date: '2026-12-02', amount: 115000, methodId: methodId(db, 'Cash') });
  const pl = await profitAndLoss(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(pl.salesRevenue, 100000);
  assert.equal(await accountBalance(db, 'vat'), 15000);
  // Expense with claimable VAT: Rs 230 incl. Rs 30 VAT
  const cat = db.get("SELECT id FROM fin_expense_categories WHERE name = 'Packaging'").id;
  await fin.recordExpense(db, owner, { key: 'vat-exp-1', date: '2026-12-03', categoryId: cat, description: 'Boxes', amount: 23000, tax: 3000, methodId: methodId(db, 'Cash') });
  assert.equal(await accountBalance(db, 'vat'), 12000, 'output 150 - input 30 = 120 due');
  assert.equal((await trialBalance(db)).balanced, true);
  assert.equal((await integrityCheck(db)).ok, true);
});

test('VAT off (the default): claiming VAT is refused, no VAT on sales', async () => {
  const db = makeDb();
  seedProducts(db);
  const cat = db.get("SELECT id FROM fin_expense_categories WHERE name = 'Packaging'").id;
  await assert.rejects(
    fin.recordExpense(db, owner, { key: 'novat-1', date: '2026-12-03', categoryId: cat, description: 'Boxes', amount: 23000, tax: 3000, methodId: methodId(db, 'Cash') }),
    /VAT registration/,
  );
  const s = await fin.createSale(db, owner, { key: 'novat-sale', date: '2026-12-02', customer: { name: 'X' }, lines: [{ productId: 1, qty: 1 }] });
  assert.equal(db.get('SELECT tax_cents, tax_mode FROM fin_sales WHERE id = ?', s.id).tax_mode, 'none');
});

test('payment before delivery is a deposit, not revenue', async () => {
  const db = makeDb();
  const p = seedProducts(db);
  await fin.recordOpening(db, owner, { date: '2026-12-01', stock: [{ productId: p.dryer, qty: 2, unitCost: 70000 }] });
  const s = await fin.createSale(db, owner, { key: 'dep-sale-1', date: '2026-12-02', customer: { name: 'D' }, lines: [{ productId: p.dryer, qty: 1 }] });
  await fin.recordCustomerPayment(db, owner, { key: 'dep-pay-1', saleId: s.id, date: '2026-12-02', amount: 134500, methodId: methodId(db, 'Cash') });
  let pl = await profitAndLoss(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(pl.salesRevenue, 0);
  assert.equal(await accountBalance(db, 'customer_deposits'), 134500);
  await fin.deliverSale(db, owner, s.id, { date: '2026-12-03' });
  pl = await profitAndLoss(db, { from: '2026-12-01', to: '2026-12-31' });
  assert.equal(pl.salesRevenue, 134500);
  assert.equal(pl.grossProfit, 134500 - 70000);
  assert.equal(await accountBalance(db, 'customer_deposits'), 0);
  assert.equal(await accountBalance(db, 'receivable'), 0);
  assert.equal((await integrityCheck(db)).ok, true);
});

test('opening balances can only be entered once and set the start of the books', async () => {
  const db = makeDb();
  await fin.recordOpening(db, owner, { date: '2026-12-01', balances: [{ account: accountId(db, '1000'), debit: 5000 }] });
  await assert.rejects(fin.recordOpening(db, owner, { date: '2026-12-01', balances: [] }), /already entered/);
  await assert.rejects(
    fin.recordOwnerMoney(db, owner, { key: 'early', date: '2026-11-30', kind: 'contribution', amount: 100, accountId: accountId(db, '1000') }),
    /books start on 2026-12-01/,
  );
});
