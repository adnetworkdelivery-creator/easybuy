// Finance operations. Each one reads what it needs, then writes the document,
// stock changes, journal entry and audit row in ONE atomic batch.
//
// `db` is a small adapter so the same code runs on D1 and in tests:
//   all(sql, params) -> rows
//   batch(statements) -> runs [{ sql, params }] in one transaction
// See d1Adapter() at the bottom for the Cloudflare version.

import { FinanceError, assertCents, assertDate, roundDiv, sumCents } from './money.js';
import { computeSale, costOut, landedCosts, stockIn } from './calc.js';
import { entryStatements, guard, guardChanged, loadAccounts, reversalEntry } from './ledger.js';
import * as rules from './postings.js';

const first = async (db, sql, params = []) => (await db.all(sql, params))[0] ?? null;

// entityId: a number, null, or { sql, params } for a row created in the same batch
function audit(user, action, entity, entityId, { before = null, after = null, reason = null } = {}) {
  const id = entityId !== null && typeof entityId === 'object' ? entityId : { sql: '?', params: [entityId] };
  return {
    sql: `INSERT INTO fin_audit_log (username, ip, action, entity, entity_id, before_json, after_json, reason)
          VALUES (?, ?, ?, ?, ${id.sql}, ?, ?, ?)`,
    params: [user.username, user.ip ?? null, action, entity, ...id.params,
      before === null ? null : JSON.stringify(before), after === null ? null : JSON.stringify(after), reason],
  };
}

// Numbered documents (S-2026-0001 etc.): year + next seq, computed inside the INSERT
const nextSeq = (table) => `(SELECT COALESCE(MAX(seq), 0) + 1 FROM ${table} WHERE year = ?)`;

export async function loadSettings(db) {
  const rows = await db.all("SELECT key, value FROM settings WHERE key LIKE 'fin_%' OR key LIKE 'vat_%'", []);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const registered = s.vat_registered === '1';
  return {
    booksStart: s.fin_books_start || null,
    lockedThrough: s.fin_locked_through || null,
    allowNegativeStock: s.fin_allow_negative_stock === '1',
    vat: {
      registered,
      rateBp: Number(s.vat_rate_bp || 0),
      mode: registered ? (s.vat_price_mode === 'exclusive' ? 'exclusive' : 'inclusive') : 'none',
      startDate: s.vat_start_date || null,
    },
  };
}

function assertOpen(settings, date) {
  if (settings.lockedThrough && date <= settings.lockedThrough) {
    throw new FinanceError(`The books are closed up to ${settings.lockedThrough}. Choose a later date.`, 'period_locked');
  }
  if (settings.booksStart && date < settings.booksStart) {
    throw new FinanceError(`The books start on ${settings.booksStart}. Choose that date or later.`, 'before_books_start');
  }
}

async function context(db, user) {
  if (!user?.username) throw new FinanceError('Not signed in.', 'unauthorized');
  const [accounts, settings] = await Promise.all([loadAccounts(db), loadSettings(db)]);
  return { db, user, accounts, settings };
}

function moneyAccount(ctx, accountId) {
  const acc = ctx.accounts.byId.get(accountId);
  if (!acc || !acc.money_kind || !acc.is_active) throw new FinanceError('Choose a cash, bank or wallet account.', 'invalid_account');
  return acc;
}

async function paymentMethod(ctx, methodId) {
  const m = await first(ctx.db, 'SELECT id, name, account_id, is_active FROM fin_payment_methods WHERE id = ?', [methodId]);
  if (!m || !m.is_active) throw new FinanceError('Choose a payment method.', 'invalid_method');
  return m;
}

// Product stock changes: optimistic update (fails the batch if someone else
// changed the same product in between) plus a movement row.
function stockStatements(product, next, { date, kind, qtyChange, valueChange, sourceType, sourceKey, entryKey, note }) {
  return [
    {
      sql: `UPDATE products SET qty_on_hand = ?, stock_value_cents = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ? AND qty_on_hand = ? AND stock_value_cents = ?`,
      params: [next.qty, next.value, product.id, product.qty_on_hand, product.stock_value_cents],
    },
    guardChanged(),
    {
      sql: `INSERT INTO fin_stock_movements
              (product_id, movement_date, kind, qty_change, value_change_cents, qty_after, value_after_cents, source_type, source_id, entry_id, note)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${sourceKey.sql}, (SELECT id FROM fin_journal_entries WHERE idempotency_key = ?), ?)`,
      params: [product.id, date, kind, qtyChange, valueChange, next.qty, next.value, sourceType, ...sourceKey.params, entryKey, note ?? null],
    },
  ];
}

const sourceById = (id) => ({ sql: '?', params: [id] });
const sourceByKey = (table, key) => ({ sql: `(SELECT id FROM ${table} WHERE idempotency_key = ?)`, params: [key] });

async function loadProducts(db, ids) {
  if (!ids.length) return new Map();
  const unique = [...new Set(ids)];
  const rows = await db.all(
    `SELECT id, name, price_cents, track_stock, qty_on_hand, stock_value_cents, tax_class FROM products WHERE id IN (${unique.map(() => '?').join(',')})`,
    unique,
  );
  if (rows.length !== unique.length) throw new FinanceError('A product on this document no longer exists.', 'unknown_product');
  return new Map(rows.map((r) => [r.id, r]));
}

// ---------------------------------------------------------------------------
// Opening balances and opening stock (once, on the first day of the books)
// ---------------------------------------------------------------------------
export async function recordOpening(db, user, { date, balances = [], stock = [] }) {
  const ctx = await context(db, user);
  assertDate(date);
  if (ctx.settings.booksStart) throw new FinanceError('Opening balances were already entered.', 'already_opened');

  const products = await loadProducts(db, stock.map((s) => s.productId));
  const statements = [];
  const stockLines = [];
  for (const s of stock) {
    const p = products.get(s.productId);
    assertCents(s.unitCost, 'Unit cost');
    const value = s.qty * s.unitCost;
    const next = stockIn({ qty: p.qty_on_hand, value: p.stock_value_cents }, s.qty, value);
    stockLines.push({ account: 'inventory', debit: value, productId: p.id });
    statements.push(
      { sql: 'UPDATE products SET track_stock = 1 WHERE id = ?', params: [p.id] },
      ...stockStatements(p, next, {
        date, kind: 'opening', qtyChange: s.qty, valueChange: value, sourceType: 'opening',
        sourceKey: sourceById(null), entryKey: 'opening', note: 'Opening stock',
      }),
    );
  }
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: 'Opening balances', sourceType: 'opening', key: 'opening', createdBy: user.username,
    lines: rules.openingBalances([...balances, ...stockLines]),
  });
  await db.batch([
    ...entrySql,
    ...statements,
    { sql: "INSERT INTO settings (key, value) VALUES ('fin_books_start', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", params: [date] },
    audit(user, 'opening', 'books', null, { after: { date, balances: balances.length, stock: stock.length } }),
  ]);
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------
async function customerFor(ctx, customer) {
  if (customer?.id) {
    const row = await first(ctx.db, 'SELECT id FROM fin_customers WHERE id = ?', [customer.id]);
    if (!row) throw new FinanceError('Customer not found.', 'not_found');
    return { id: row.id, statements: [] };
  }
  const name = String(customer?.name ?? '').trim();
  if (!name) throw new FinanceError('Enter the customer name.', 'customer_required');
  const phone = customer.phone ? String(customer.phone).replace(/\D/g, '') : null;
  if (phone) {
    const row = await first(ctx.db, 'SELECT id FROM fin_customers WHERE phone = ?', [phone]);
    if (row) return { id: row.id, statements: [] };
  }
  // New customer, created in the same batch as the sale
  return { id: null, statements: [{ sql: 'INSERT INTO fin_customers (name, phone, area) VALUES (?, ?, ?)', params: [name, phone, customer.area ?? null] }] };
}

// ---------------------------------------------------------------------------
// Sales
// ---------------------------------------------------------------------------
// input: { key, date, customer: {id}|{name, phone, area}, lines: [{ productId?, description, colour?, qty, unitPrice, discount? }],
//          orderDiscount?, delivery?, notes?, deliveredOn? (delivers at once) }
export async function createSale(db, user, input) {
  const ctx = await context(db, user);
  assertDate(input.date, 'Sale date');
  assertOpen(ctx.settings, input.date);
  if (typeof input.key !== 'string' || input.key.length < 8) throw new FinanceError('Missing form key.', 'bad_request');
  const existing = await first(db, 'SELECT id FROM fin_sales WHERE idempotency_key = ?', [input.key]);
  if (existing) return { id: existing.id, duplicate: true };

  const products = await loadProducts(db, input.lines.map((l) => l.productId).filter(Boolean));
  const lines = input.lines.map((l) => {
    const p = l.productId ? products.get(l.productId) : null;
    return {
      product_id: p?.id ?? null,
      description: String(l.description ?? p?.name ?? '').trim(),
      colour: l.colour ?? null,
      qty: l.qty,
      unit_price_cents: l.unitPrice ?? p?.price_cents,
      discount_cents: l.discount ?? 0,
      tax_class: p?.tax_class ?? 'standard',
    };
  });
  const vat = ctx.settings.vat;
  const applyVat = vat.registered && (!vat.startDate || input.date >= vat.startDate);
  const totals = computeSale(lines, {
    orderDiscount: input.orderDiscount ?? 0,
    delivery: input.delivery ?? 0,
    taxMode: applyVat ? vat.mode : 'none',
    rateBp: applyVat ? vat.rateBp : 0,
  });

  const customer = await customerFor(ctx, input.customer);
  const customerIdSql = customer.id ? { sql: '?', params: [customer.id] } : { sql: '(SELECT MAX(id) FROM fin_customers)', params: [] };
  const year = Number(input.date.slice(0, 4));
  const saleId = sourceByKey('fin_sales', input.key);
  const statements = [
    ...customer.statements,
    {
      sql: `INSERT INTO fin_sales (year, seq, sale_date, customer_id, status, gross_cents, line_discount_cents, order_discount_cents,
              delivery_cents, tax_cents, total_cents, tax_mode, tax_rate_bp, notes, idempotency_key, created_by)
            VALUES (?, ${nextSeq('fin_sales')}, ?, ${customerIdSql.sql}, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [year, year, input.date, ...customerIdSql.params, totals.gross, totals.lineDiscount, totals.orderDiscount,
        totals.delivery, totals.tax, totals.total, totals.taxMode, totals.rateBp, input.notes ?? null, input.key, user.username],
    },
    ...lines.map((l, i) => ({
      sql: `INSERT INTO fin_sale_lines (sale_id, line_no, product_id, description, colour, qty, unit_price_cents, discount_cents,
              tax_class, amount_cents, tax_cents)
            VALUES (${saleId.sql}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [...saleId.params, i + 1, l.product_id, l.description, l.colour, l.qty, l.unit_price_cents, l.discount_cents,
        l.tax_class, totals.lines[i].amount, totals.lines[i].tax],
    })),
    audit(user, 'create', 'sale', saleId, { after: { key: input.key, lines, total: totals.total, tax: totals.tax } }),
  ];
  await db.batch(statements);
  const sale = await first(db, 'SELECT id FROM fin_sales WHERE idempotency_key = ?', [input.key]);
  if (input.deliveredOn) await deliverSale(db, user, sale.id, { date: input.deliveredOn });
  return { id: sale.id, duplicate: false };
}

export async function loadSale(db, saleId) {
  const sale = await first(db, 'SELECT * FROM fin_sales WHERE id = ?', [saleId]);
  if (!sale) throw new FinanceError('Sale not found.', 'not_found');
  sale.lines = await db.all('SELECT * FROM fin_sale_lines WHERE sale_id = ? ORDER BY line_no', [saleId]);
  return sale;
}

// Revenue and cost are recognised here, once.
export async function deliverSale(db, user, saleId, { date }) {
  const ctx = await context(db, user);
  assertDate(date, 'Delivery date');
  assertOpen(ctx.settings, date);
  const sale = await loadSale(db, saleId);
  if (sale.status === 'delivered') throw new FinanceError('This sale is already delivered.', 'already_delivered');
  if (sale.status !== 'confirmed') throw new FinanceError('Only a confirmed sale can be delivered.', 'bad_status');
  if (date < sale.sale_date) throw new FinanceError('Delivery cannot be before the sale date.');

  const key = `sale:${sale.id}:v${sale.version}:deliver`;
  const products = await loadProducts(db, sale.lines.map((l) => l.product_id).filter(Boolean));
  // Several lines can be the same product (e.g. two colours): cost them in turn
  const state = new Map([...products.values()].map((p) => [p.id, { qty: p.qty_on_hand, value: p.stock_value_cents }]));
  const costLines = [];
  const lineCostSql = [];
  for (const line of sale.lines) {
    const p = line.product_id ? products.get(line.product_id) : null;
    if (!p || !p.track_stock) continue;
    const before = state.get(p.id);
    const cost = costOut(before, line.qty, { allowNegative: ctx.settings.allowNegativeStock });
    state.set(p.id, { qty: before.qty - line.qty, value: before.value - cost });
    costLines.push({ productId: p.id, cost, qty: line.qty });
    lineCostSql.push({ sql: 'UPDATE fin_sale_lines SET cost_cents = ? WHERE id = ?', params: [cost, line.id] });
  }
  const stockSql = [];
  for (const [productId, next] of state) {
    const p = products.get(productId);
    if (!p.track_stock) continue;
    const moved = costLines.filter((c) => c.productId === productId);
    if (!moved.length) continue;
    stockSql.push(...stockStatements(p, next, {
      date, kind: 'sale', qtyChange: -sumCents(moved.map((m) => m.qty)), valueChange: -sumCents(moved.map((m) => m.cost)),
      sourceType: 'sale', sourceKey: sourceById(sale.id), entryKey: key, note: `S-${sale.year}-${String(sale.seq).padStart(4, '0')}`,
    }));
  }
  const totalCost = sumCents(costLines.map((c) => c.cost));
  const revenue = sumCents(sale.lines.map((l) => (sale.tax_mode === 'exclusive' ? l.amount_cents : l.amount_cents - l.tax_cents)));
  const lineTax = sumCents(sale.lines.map((l) => l.tax_cents));
  const deliveryTax = sale.tax_cents - lineTax;
  const deliveryRevenue = sale.tax_mode === 'exclusive' ? sale.delivery_cents : sale.delivery_cents - deliveryTax;

  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date,
    description: `Sale S-${sale.year}-${String(sale.seq).padStart(4, '0')} delivered`,
    sourceType: 'sale', sourceId: sale.id, key, createdBy: user.username,
    lines: rules.saleDelivered({
      customerId: sale.customer_id, total: sale.total_cents, revenue, deliveryRevenue, tax: sale.tax_cents,
      depositApplied: Math.min(sale.paid_cents, sale.total_cents),
    }, costLines),
  });
  await db.batch([
    ...entrySql,
    ...lineCostSql,
    ...stockSql,
    {
      sql: `UPDATE fin_sales SET status = 'delivered', delivered_on = ?, cost_cents = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
            WHERE id = ? AND status = 'confirmed' AND version = ?`,
      params: [date, totalCost, sale.id, sale.version],
    },
    guardChanged(),
    audit(user, 'deliver', 'sale', sale.id, { after: { date, cost: totalCost } }),
  ]);
}

// Cancel before delivery: nothing was recognised, so nothing is reversed.
// Any money already received stays as the customer's credit until refunded.
export async function cancelSale(db, user, saleId, { reason }) {
  if (!reason || !String(reason).trim()) throw new FinanceError('Give a reason for cancelling.', 'reason_required');
  const sale = await loadSale(db, saleId);
  if (sale.status === 'delivered') throw new FinanceError('A delivered sale cannot be cancelled. Record a return instead.', 'bad_status');
  if (sale.status === 'cancelled') throw new FinanceError('This sale is already cancelled.', 'bad_status');
  await db.batch([
    {
      sql: `UPDATE fin_sales SET status = 'cancelled', cancel_reason = ?, version = version + 1,
              updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now') WHERE id = ? AND version = ?`,
      params: [String(reason).trim(), sale.id, sale.version],
    },
    guardChanged(),
    audit(user, 'cancel', 'sale', sale.id, { before: { status: sale.status }, reason: String(reason).trim() }),
  ]);
}

// Amount the customer still owes on a sale (negative = we owe them)
export const saleBalance = (sale) =>
  (sale.status === 'delivered' ? sale.total_cents - sale.returned_cents : 0) - sale.paid_cents;

export async function recordCustomerPayment(db, user, { key, saleId, date, amount, methodId, reference, notes }) {
  const ctx = await context(db, user);
  assertDate(date, 'Payment date');
  assertOpen(ctx.settings, date);
  assertCents(amount, 'Amount', { min: 1 });
  const dupe = await first(db, 'SELECT id FROM fin_customer_payments WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  const sale = await loadSale(db, saleId);
  if (sale.status === 'cancelled' || sale.status === 'draft') throw new FinanceError('This sale cannot take payments.', 'bad_status');
  const method = await paymentMethod(ctx, methodId);
  moneyAccount(ctx, method.account_id);

  // After delivery the payment settles the receivable; any extra (or anything before delivery) is a deposit/credit
  const due = sale.status === 'delivered' ? Math.max(saleBalance(sale), 0) : 0;
  const toReceivable = Math.min(amount, due);
  const toDeposit = amount - toReceivable;
  const entryKey = `cpay:${key}`;
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `Payment for S-${sale.year}-${String(sale.seq).padStart(4, '0')} (${method.name})`,
    sourceType: 'sale_payment', key: entryKey, createdBy: user.username,
    lines: rules.customerPaymentIn({ moneyAccountId: method.account_id, customerId: sale.customer_id, toReceivable, toDeposit }),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_customer_payments (direction, customer_id, sale_id, paid_on, amount_cents, method_id, account_id, reference, notes, idempotency_key, created_by)
            VALUES ('in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [sale.customer_id, sale.id, date, amount, method.id, method.account_id, reference ?? null, notes ?? null, key, user.username],
    },
    ...entrySql,
    { sql: 'UPDATE fin_journal_entries SET source_id = (SELECT id FROM fin_customer_payments WHERE idempotency_key = ?) WHERE idempotency_key = ?', params: [key, entryKey] },
    {
      sql: 'UPDATE fin_sales SET paid_cents = paid_cents + ?, updated_at = strftime(\'%Y-%m-%dT%H:%M:%SZ\', \'now\') WHERE id = ? AND paid_cents = ?',
      params: [amount, sale.id, sale.paid_cents],
    },
    guardChanged(),
    audit(user, 'payment', 'sale', sale.id, { after: { amount, method: method.name, toReceivable, toDeposit } }),
  ]);
  return { duplicate: false, toReceivable, toDeposit };
}

// Customer's deposit/credit balance held in account 2100 (credit balance = we hold their money)
async function customerDepositBalance(ctx, customerId) {
  const acc = ctx.accounts.byRole.get('customer_deposits');
  const row = await first(ctx.db,
    'SELECT COALESCE(SUM(credit_cents) - SUM(debit_cents), 0) AS bal FROM fin_journal_lines WHERE account_id = ? AND customer_id = ?',
    [acc.id, customerId]);
  return row.bal;
}

export async function refundCustomer(db, user, { key, saleId, date, amount, methodId, reason }) {
  const ctx = await context(db, user);
  assertDate(date, 'Refund date');
  assertOpen(ctx.settings, date);
  assertCents(amount, 'Amount', { min: 1 });
  if (!reason || !String(reason).trim()) throw new FinanceError('Give a reason for the refund.', 'reason_required');
  const dupe = await first(db, 'SELECT id FROM fin_customer_payments WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  const sale = await loadSale(db, saleId);
  const owed = -saleBalance(sale);
  if (amount > owed) throw new FinanceError(`Only ${owed} cents can be refunded on this sale.`, 'refund_too_large');
  const method = await paymentMethod(ctx, methodId);
  moneyAccount(ctx, method.account_id);
  const deposit = await customerDepositBalance(ctx, sale.customer_id);
  const fromDeposit = Math.min(amount, Math.max(deposit, 0));
  const fromReceivable = amount - fromDeposit;
  const entryKey = `crefund:${key}`;
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `Refund on S-${sale.year}-${String(sale.seq).padStart(4, '0')}: ${String(reason).trim()}`.slice(0, 200),
    sourceType: 'sale_payment', key: entryKey, createdBy: user.username,
    lines: rules.customerRefund({ moneyAccountId: method.account_id, customerId: sale.customer_id, fromReceivable, fromDeposit }),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_customer_payments (direction, customer_id, sale_id, paid_on, amount_cents, method_id, account_id, notes, idempotency_key, created_by)
            VALUES ('out', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [sale.customer_id, sale.id, date, amount, method.id, method.account_id, String(reason).trim(), key, user.username],
    },
    ...entrySql,
    { sql: 'UPDATE fin_sales SET paid_cents = paid_cents - ? WHERE id = ? AND paid_cents = ?', params: [amount, sale.id, sale.paid_cents] },
    guardChanged(),
    audit(user, 'refund', 'sale', sale.id, { after: { amount, fromReceivable, fromDeposit }, reason: String(reason).trim() }),
  ]);
  return { duplicate: false };
}

// Goods back after delivery. lines: [{ saleLineId, qty, condition: 'restock'|'damaged' }]
export async function returnSale(db, user, { key, saleId, date, reason, lines }) {
  const ctx = await context(db, user);
  assertDate(date, 'Return date');
  assertOpen(ctx.settings, date);
  if (!reason || !String(reason).trim()) throw new FinanceError('Give a reason for the return.', 'reason_required');
  const dupe = await first(db, 'SELECT id FROM fin_sale_returns WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  const sale = await loadSale(db, saleId);
  if (sale.status !== 'delivered') throw new FinanceError('Only delivered sales can have returns. Cancel the sale instead.', 'bad_status');

  const entryKey = `return:${key}`;
  const returnId = sourceByKey('fin_sale_returns', key);
  const products = await loadProducts(db, sale.lines.map((l) => l.product_id).filter(Boolean));
  const state = new Map([...products.values()].map((p) => [p.id, { qty: p.qty_on_hand, value: p.stock_value_cents }]));
  const details = [];
  for (const r of lines) {
    const line = sale.lines.find((l) => l.id === r.saleLineId);
    if (!line) throw new FinanceError('That product is not on this sale.');
    if (!Number.isSafeInteger(r.qty) || r.qty < 1 || line.qty_returned + r.qty > line.qty) {
      throw new FinanceError(`You can return at most ${line.qty - line.qty_returned} of "${line.description}".`, 'too_many_returned');
    }
    // Shares of the line, the last units take what is left (no rounding drift)
    const share = (total) => {
      const after = line.qty_returned + r.qty === line.qty
        ? total
        : roundDiv(total * (line.qty_returned + r.qty), line.qty);
      return after - roundDiv(total * line.qty_returned, line.qty);
    };
    const lineTotal = sale.tax_mode === 'exclusive' ? line.amount_cents + line.tax_cents : line.amount_cents;
    details.push({ line, r, credit: share(lineTotal), tax: share(line.tax_cents), cost: share(line.cost_cents) });
  }
  const credit = sumCents(details.map((d) => d.credit));
  const creditTax = sumCents(details.map((d) => d.tax));
  const costLines = details.filter((d) => d.line.cost_cents > 0 || d.line.product_id)
    .filter((d) => d.line.product_id && products.get(d.line.product_id).track_stock)
    .map((d) => ({ productId: d.line.product_id, cost: d.cost, condition: d.r.condition, qty: d.r.qty }));

  const stockSql = [];
  for (const c of costLines.filter((x) => x.condition === 'restock')) {
    const p = products.get(c.productId);
    const before = state.get(p.id);
    const next = c.cost > 0 || c.qty > 0 ? { qty: before.qty + c.qty, value: before.value + c.cost } : before;
    stockSql.push(...stockStatements({ ...p, qty_on_hand: before.qty, stock_value_cents: before.value }, next, {
      date, kind: 'sale_return', qtyChange: c.qty, valueChange: c.cost, sourceType: 'sale_return',
      sourceKey: returnId, entryKey, note: String(reason).trim().slice(0, 200),
    }));
    state.set(p.id, next);
  }
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `Return on S-${sale.year}-${String(sale.seq).padStart(4, '0')}`,
    sourceType: 'sale_return', key: entryKey, createdBy: user.username, memo: String(reason).trim(),
    lines: rules.saleReturn({ customerId: sale.customer_id, credit, creditTax }, costLines),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_sale_returns (sale_id, return_date, reason, credit_cents, cost_cents, idempotency_key, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      params: [sale.id, date, String(reason).trim(), credit, sumCents(details.map((d) => d.cost)), key, user.username],
    },
    ...details.map((d) => ({
      sql: `INSERT INTO fin_sale_return_lines (return_id, sale_line_id, qty, condition, credit_cents, cost_cents)
            VALUES (${returnId.sql}, ?, ?, ?, ?, ?)`,
      params: [...returnId.params, d.line.id, d.r.qty, d.r.condition, d.credit, d.cost],
    })),
    ...details.map((d) => ({
      sql: 'UPDATE fin_sale_lines SET qty_returned = qty_returned + ? WHERE id = ? AND qty_returned = ?',
      params: [d.r.qty, d.line.id, d.line.qty_returned],
    })),
    ...entrySql,
    { sql: 'UPDATE fin_journal_entries SET source_id = (SELECT id FROM fin_sale_returns WHERE idempotency_key = ?) WHERE idempotency_key = ?', params: [key, entryKey] },
    ...stockSql,
    { sql: 'UPDATE fin_sales SET returned_cents = returned_cents + ? WHERE id = ? AND returned_cents = ?', params: [credit, sale.id, sale.returned_cents] },
    guardChanged(),
    audit(user, 'return', 'sale', sale.id, { after: { credit, lines: lines.length }, reason: String(reason).trim() }),
  ]);
  return { duplicate: false, credit };
}

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------
export async function recordExpense(db, user, input) {
  const ctx = await context(db, user);
  const { key, date, categoryId, description, payee, supplierId, amount, tax = 0, methodId, paid = true, notes } = input;
  assertDate(date, 'Expense date');
  assertOpen(ctx.settings, date);
  assertCents(amount, 'Amount', { min: 1 });
  assertCents(tax, 'VAT');
  if (tax > 0 && !ctx.settings.vat.registered) throw new FinanceError('VAT can only be claimed when VAT registration is switched on.', 'vat_off');
  const dupe = await first(db, 'SELECT id FROM fin_expenses WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  const category = await first(db, 'SELECT id, name, account_id, is_active FROM fin_expense_categories WHERE id = ?', [categoryId]);
  if (!category || !category.is_active) throw new FinanceError('Choose an expense category.', 'invalid_category');
  let method = null;
  if (paid) {
    method = await paymentMethod(ctx, methodId);
    moneyAccount(ctx, method.account_id);
  } else if (!supplierId) {
    throw new FinanceError('An unpaid expense needs a supplier.', 'supplier_required');
  }
  const year = Number(date.slice(0, 4));
  const entryKey = `expense:${key}`;
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `${category.name}: ${description}`.slice(0, 200), sourceType: 'expense', key: entryKey, createdBy: user.username,
    lines: rules.expense({ expenseAccountId: category.account_id, amount, tax, paid, moneyAccountId: method?.account_id, supplierId }),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_expenses (year, seq, expense_date, category_id, description, payee, supplier_id, amount_cents, tax_cents,
              status, method_id, account_id, notes, recurring_id, idempotency_key, created_by)
            VALUES (?, ${nextSeq('fin_expenses')}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [year, year, date, category.id, description, payee ?? null, supplierId ?? null, amount, tax,
        paid ? 'paid' : 'unpaid', method?.id ?? null, method?.account_id ?? null, notes ?? null, input.recurringId ?? null, key, user.username],
    },
    ...entrySql,
    { sql: 'UPDATE fin_journal_entries SET source_id = (SELECT id FROM fin_expenses WHERE idempotency_key = ?) WHERE idempotency_key = ?', params: [key, entryKey] },
    audit(user, 'create', 'expense', null, { after: { key, amount, category: category.name, paid } }),
  ]);
  return { duplicate: false };
}

// Corrections are reversals: the original stays visible, a mirror entry cancels it.
export async function voidExpense(db, user, expenseId, { date, reason }) {
  const ctx = await context(db, user);
  assertDate(date);
  assertOpen(ctx.settings, date);
  const exp = await first(db, 'SELECT * FROM fin_expenses WHERE id = ?', [expenseId]);
  if (!exp) throw new FinanceError('Expense not found.', 'not_found');
  if (exp.status === 'voided') throw new FinanceError('This expense is already voided.', 'bad_status');
  const original = await first(db, "SELECT * FROM fin_journal_entries WHERE idempotency_key = ?", [`expense:${exp.idempotency_key}`]);
  original.lines = await db.all('SELECT * FROM fin_journal_lines WHERE entry_id = ? ORDER BY line_no', [original.id]);
  const { statements: entrySql } = entryStatements(ctx.accounts,
    reversalEntry(original, { date, key: `reverse:${original.id}`, createdBy: user.username, reason }));
  await db.batch([
    ...entrySql,
    { sql: "UPDATE fin_expenses SET status = 'voided', void_reason = ? WHERE id = ? AND status <> 'voided'", params: [String(reason).trim(), exp.id] },
    guardChanged(),
    audit(user, 'void', 'expense', exp.id, { before: { status: exp.status }, reason: String(reason).trim() }),
  ]);
}

// ---------------------------------------------------------------------------
// Purchases and suppliers
// ---------------------------------------------------------------------------
export async function createSupplier(db, user, { name, phone = null, email = null }) {
  await db.batch([
    { sql: 'INSERT INTO fin_suppliers (name, phone, email) VALUES (?, ?, ?)', params: [String(name).trim(), phone, email] },
    audit(user, 'create', 'supplier', null, { after: { name } }),
  ]);
  return (await first(db, 'SELECT id FROM fin_suppliers WHERE name = ?', [String(name).trim()])).id;
}

// input: { key, supplierId, invoiceNo, date, dueDate?, lines: [{ productId? | accountId?, description, qty, unitCost }], extraCosts?, tax? }
export async function recordPurchase(db, user, input) {
  const ctx = await context(db, user);
  const { key, supplierId, invoiceNo = null, date, dueDate = null, extraCosts = 0, tax = 0 } = input;
  assertDate(date, 'Invoice date');
  assertOpen(ctx.settings, date);
  if (tax > 0 && !ctx.settings.vat.registered) throw new FinanceError('VAT can only be claimed when VAT registration is switched on.', 'vat_off');
  const dupe = await first(db, 'SELECT id FROM fin_purchases WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  if (invoiceNo) {
    const same = await first(db, "SELECT id FROM fin_purchases WHERE supplier_id = ? AND invoice_no = ? AND status = 'posted'", [supplierId, invoiceNo]);
    if (same) throw new FinanceError(`Invoice ${invoiceNo} from this supplier is already recorded.`, 'duplicate_invoice');
  }
  const supplier = await first(db, 'SELECT id, name FROM fin_suppliers WHERE id = ?', [supplierId]);
  if (!supplier) throw new FinanceError('Choose a supplier.', 'invalid_supplier');

  const lines = input.lines.map((l) => ({ product_id: l.productId ?? null, account_id: l.accountId ?? null, description: l.description, qty: l.qty, unit_cost_cents: l.unitCost }));
  const landed = landedCosts(lines, extraCosts);
  const total = landed.goods + extraCosts + tax;
  const products = await loadProducts(db, lines.map((l) => l.product_id).filter(Boolean));
  const year = Number(date.slice(0, 4));
  const purchaseId = sourceByKey('fin_purchases', key);
  const entryKey = `purchase:${key}`;

  const state = new Map([...products.values()].map((p) => [p.id, { qty: p.qty_on_hand, value: p.stock_value_cents }]));
  const stockSql = [];
  lines.forEach((l, i) => {
    if (!l.product_id) return;
    const p = products.get(l.product_id);
    const before = state.get(p.id);
    const next = stockIn(before, l.qty, landed.lines[i]);
    stockSql.push(...stockStatements({ ...p, qty_on_hand: before.qty, stock_value_cents: before.value }, next, {
      date, kind: 'purchase', qtyChange: l.qty, valueChange: landed.lines[i], sourceType: 'purchase',
      sourceKey: purchaseId, entryKey, note: invoiceNo,
    }));
    state.set(p.id, next);
  });
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `Purchase from ${supplier.name}${invoiceNo ? `, invoice ${invoiceNo}` : ''}`.slice(0, 200),
    sourceType: 'purchase', key: entryKey, createdBy: user.username,
    lines: rules.purchase(
      { supplierId, total, tax },
      lines.map((l, i) => (l.product_id ? { productId: l.product_id, value: landed.lines[i] } : null)).filter(Boolean),
      lines.map((l, i) => (l.account_id ? { accountId: l.account_id, value: landed.lines[i] } : null)).filter(Boolean),
    ),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_purchases (year, seq, supplier_id, invoice_no, invoice_date, due_date, goods_cents, extra_costs_cents, tax_cents,
              total_cents, idempotency_key, created_by)
            VALUES (?, ${nextSeq('fin_purchases')}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [year, year, supplierId, invoiceNo, date, dueDate, landed.goods, extraCosts, tax, total, key, user.username],
    },
    ...lines.map((l, i) => ({
      sql: `INSERT INTO fin_purchase_lines (purchase_id, line_no, product_id, account_id, description, qty, unit_cost_cents, landed_cents)
            VALUES (${purchaseId.sql}, ?, ?, ?, ?, ?, ?, ?)`,
      params: [...purchaseId.params, i + 1, l.product_id, l.account_id, l.description, l.qty, l.unit_cost_cents, landed.lines[i]],
    })),
    ...lines.filter((l) => l.product_id).map((l) => ({ sql: 'UPDATE products SET track_stock = 1 WHERE id = ?', params: [l.product_id] })),
    ...entrySql,
    { sql: `UPDATE fin_journal_entries SET source_id = ${purchaseId.sql} WHERE idempotency_key = ?`, params: [...purchaseId.params, entryKey] },
    ...stockSql,
    audit(user, 'create', 'purchase', null, { after: { key, supplier: supplier.name, invoiceNo, total } }),
  ]);
  return { duplicate: false, total };
}

export async function paySupplier(db, user, { key, supplierId, purchaseId = null, date, amount, methodId, reference = null }) {
  const ctx = await context(db, user);
  assertDate(date, 'Payment date');
  assertOpen(ctx.settings, date);
  assertCents(amount, 'Amount', { min: 1 });
  const dupe = await first(db, 'SELECT id FROM fin_supplier_payments WHERE idempotency_key = ?', [key]);
  if (dupe) return { id: dupe.id, duplicate: true };
  const method = await paymentMethod(ctx, methodId);
  moneyAccount(ctx, method.account_id);
  const statements = [];
  if (purchaseId) {
    const p = await first(db, 'SELECT * FROM fin_purchases WHERE id = ? AND supplier_id = ?', [purchaseId, supplierId]);
    if (!p || p.status !== 'posted') throw new FinanceError('Purchase not found for this supplier.', 'not_found');
    if (p.paid_cents + amount > p.total_cents) throw new FinanceError(`Only ${p.total_cents - p.paid_cents} cents are still owed on this invoice.`, 'overpayment');
    statements.push(
      { sql: 'UPDATE fin_purchases SET paid_cents = paid_cents + ? WHERE id = ? AND paid_cents = ?', params: [amount, p.id, p.paid_cents] },
      guardChanged(),
    );
  }
  const entryKey = `spay:${key}`;
  const { statements: entrySql } = entryStatements(ctx.accounts, {
    date, description: `Payment to supplier (${method.name})`, sourceType: 'supplier_payment', key: entryKey, createdBy: user.username,
    lines: rules.supplierPayment({ supplierId, amount, moneyAccountId: method.account_id }),
  });
  await db.batch([
    {
      sql: `INSERT INTO fin_supplier_payments (supplier_id, purchase_id, paid_on, amount_cents, method_id, account_id, reference, idempotency_key, created_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [supplierId, purchaseId, date, amount, method.id, method.account_id, reference, key, user.username],
    },
    ...entrySql,
    ...statements,
    audit(user, 'payment', 'supplier', supplierId, { after: { amount, purchaseId } }),
  ]);
  return { duplicate: false };
}

// ---------------------------------------------------------------------------
// Stock adjustments (count differences, damage)
// ---------------------------------------------------------------------------
export async function adjustStock(db, user, { key, productId, date, qtyChange, unitCost = null, reason, damaged = false }) {
  const ctx = await context(db, user);
  assertDate(date);
  assertOpen(ctx.settings, date);
  if (!reason || !String(reason).trim()) throw new FinanceError('Give a reason for the adjustment.', 'reason_required');
  if (!Number.isSafeInteger(qtyChange) || qtyChange === 0) throw new FinanceError('Enter how many units to add or remove.');
  const dupe = await first(db, 'SELECT id FROM fin_journal_entries WHERE idempotency_key = ?', [`adjust:${key}`]);
  if (dupe) return { duplicate: true };
  const p = (await loadProducts(db, [productId])).get(productId);
  const before = { qty: p.qty_on_hand, value: p.stock_value_cents };
  let value;
  let next;
  if (qtyChange < 0) {
    value = costOut(before, -qtyChange);
    next = { qty: before.qty + qtyChange, value: before.value - value };
  } else {
    // Found stock is valued at the current average cost unless a cost is given
    value = unitCost !== null ? qtyChange * assertCents(unitCost, 'Unit cost') : (before.qty > 0 ? roundDiv(before.value * qtyChange, before.qty) : 0);
    next = stockIn(before, qtyChange, value);
  }
  const entryKey = `adjust:${key}`;
  const statements = [];
  if (value > 0) {
    statements.push(...entryStatements(ctx.accounts, {
      date, description: `Stock ${qtyChange < 0 ? (damaged ? 'damaged' : 'missing') : 'found'}: ${p.name}`.slice(0, 200),
      sourceType: 'stock_adjustment', sourceId: p.id, key: entryKey, createdBy: user.username, memo: String(reason).trim(),
      lines: rules.stockAdjustment({ productId: p.id, value, direction: qtyChange < 0 ? 'out' : 'in' }),
    }).statements);
  }
  await db.batch([
    ...statements,
    ...stockStatements(p, next, {
      date, kind: qtyChange < 0 ? (damaged ? 'damaged' : 'adjustment_out') : 'adjustment_in', qtyChange,
      valueChange: qtyChange < 0 ? -value : value, sourceType: 'stock_adjustment', sourceKey: sourceById(p.id), entryKey,
      note: String(reason).trim().slice(0, 200),
    }),
    { sql: 'UPDATE products SET track_stock = 1 WHERE id = ?', params: [p.id] },
    audit(user, 'adjust', 'stock', p.id, { before, after: next, reason: String(reason).trim() }),
  ]);
  return { duplicate: false, value };
}

// Owner money in/out and transfers between money accounts
export async function recordOwnerMoney(db, user, { key, date, kind, amount, accountId }) {
  const ctx = await context(db, user);
  assertDate(date);
  assertOpen(ctx.settings, date);
  assertCents(amount, 'Amount', { min: 1 });
  moneyAccount(ctx, accountId);
  const { statements } = entryStatements(ctx.accounts, {
    date, description: kind === 'contribution' ? 'Owner put money into the business' : 'Owner took money out',
    sourceType: 'owner', key: `owner:${key}`, createdBy: user.username,
    lines: rules.ownerMoney({ kind, amount, moneyAccountId: accountId }),
  });
  await db.batch([...statements, audit(user, kind, 'owner', null, { after: { amount, accountId } })]);
}

// ---------------------------------------------------------------------------
// D1 adapter
// ---------------------------------------------------------------------------
export function d1Adapter(DB) {
  return {
    all: async (sql, params = []) => (await DB.prepare(sql).bind(...params).all()).results,
    batch: (statements) => DB.batch(statements.map((s) => DB.prepare(s.sql).bind(...s.params))),
  };
}

export { guard };
