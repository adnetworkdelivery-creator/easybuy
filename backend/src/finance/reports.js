// Core ledger reports. Everything is computed from journal lines, so every
// report reconciles with every other by construction. (Formatted reports,
// filters and exports come in Stage 7; these are the numbers underneath.)

const sideSql = (from, to) => {
  const where = [];
  const params = [];
  if (from) { where.push('l.entry_date >= ?'); params.push(from); }
  if (to) { where.push('l.entry_date <= ?'); params.push(to); }
  return { where: where.length ? `AND ${where.join(' AND ')}` : '', params };
};

export async function accountTotals(db, { from = null, to = null } = {}) {
  const f = sideSql(from, to);
  return db.all(
    `SELECT a.id, a.code, a.name, a.type, a.role,
            COALESCE(SUM(l.debit_cents), 0) AS debit, COALESCE(SUM(l.credit_cents), 0) AS credit
     FROM fin_accounts a LEFT JOIN fin_journal_lines l ON l.account_id = a.id ${f.where}
     GROUP BY a.id ORDER BY a.code`,
    f.params,
  );
}

// Natural balance: assets/expenses are debit-normal, the rest credit-normal
const natural = (row) => (row.type === 'asset' || row.type === 'expense' ? row.debit - row.credit : row.credit - row.debit);

export async function trialBalance(db, { asOf = null } = {}) {
  const rows = (await accountTotals(db, { to: asOf })).filter((r) => r.debit || r.credit);
  const lines = rows.map((r) => {
    const net = r.debit - r.credit;
    return { code: r.code, name: r.name, type: r.type, debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0 };
  });
  const debit = lines.reduce((t, l) => t + l.debit, 0);
  const credit = lines.reduce((t, l) => t + l.credit, 0);
  return { lines, debit, credit, balanced: debit === credit };
}

export async function profitAndLoss(db, { from, to }) {
  const rows = await accountTotals(db, { from, to });
  const pick = (pred) => rows.filter(pred).map((r) => ({ code: r.code, name: r.name, amount: natural(r) })).filter((r) => r.amount !== 0);
  const byRole = (role) => { const r = rows.find((x) => x.role === role); return r ? natural(r) : 0; };
  const salesRevenue = byRole('sales');
  const deliveryIncome = byRole('delivery_income');
  const returns = -byRole('sales_returns'); // contra-income: a debit balance, shown as a positive deduction
  const netSales = salesRevenue + deliveryIncome - returns;
  const cogs = byRole('cogs');
  const grossProfit = netSales - cogs;
  const otherIncome = rows.filter((r) => r.type === 'income' && !['sales', 'delivery_income', 'sales_returns'].includes(r.role))
    .reduce((t, r) => t + natural(r), 0);
  const operatingExpenses = pick((r) => r.type === 'expense' && r.role !== 'cogs');
  const totalExpenses = operatingExpenses.reduce((t, r) => t + r.amount, 0);
  const netProfit = grossProfit + otherIncome - totalExpenses;
  return { from, to, salesRevenue, deliveryIncome, returns, netSales, cogs, grossProfit, otherIncome, operatingExpenses, totalExpenses, netProfit };
}

export async function balanceSheet(db, { asOf }) {
  const rows = await accountTotals(db, { to: asOf });
  const group = (type) => rows.filter((r) => r.type === type).map((r) => ({ code: r.code, name: r.name, amount: natural(r) })).filter((r) => r.amount !== 0);
  const assets = group('asset');
  const liabilities = group('liability');
  const equity = group('equity');
  // No year-end closing entries: profit to date is shown as current earnings
  const earnings = rows.filter((r) => r.type === 'income').reduce((t, r) => t + natural(r), 0)
    - rows.filter((r) => r.type === 'expense').reduce((t, r) => t + natural(r), 0);
  const total = (list) => list.reduce((t, x) => t + x.amount, 0);
  const totalAssets = total(assets);
  const totalLiabilities = total(liabilities);
  const totalEquity = total(equity) + earnings;
  return {
    asOf, assets, liabilities, equity, currentEarnings: earnings,
    totalAssets, totalLiabilities, totalEquity,
    balanced: totalAssets === totalLiabilities + totalEquity,
  };
}

export async function accountBalance(db, role, { asOf = null, customerId = null, supplierId = null } = {}) {
  const params = [role];
  let extra = '';
  if (asOf) { extra += ' AND l.entry_date <= ?'; params.push(asOf); }
  if (customerId) { extra += ' AND l.customer_id = ?'; params.push(customerId); }
  if (supplierId) { extra += ' AND l.supplier_id = ?'; params.push(supplierId); }
  const [row] = await db.all(
    `SELECT a.type, COALESCE(SUM(l.debit_cents), 0) AS debit, COALESCE(SUM(l.credit_cents), 0) AS credit
     FROM fin_accounts a LEFT JOIN fin_journal_lines l ON l.account_id = a.id ${extra}
     WHERE a.role = ? GROUP BY a.id`,
    [...params.slice(1), params[0]],
  );
  return row ? natural(row) : 0;
}

// Checks the books agree with the documents. Shown on the Accounting page;
// every check must return ok.
export async function integrityCheck(db) {
  const problems = [];
  const [unbalanced] = await db.all(
    `SELECT COUNT(*) AS n FROM (SELECT entry_id FROM fin_journal_lines GROUP BY entry_id HAVING SUM(debit_cents) <> SUM(credit_cents))`, []);
  if (unbalanced.n) problems.push(`${unbalanced.n} unbalanced journal entries`);
  const [totals] = await db.all(
    `SELECT e.id FROM fin_journal_entries e LEFT JOIN fin_journal_lines l ON l.entry_id = e.id
     GROUP BY e.id HAVING COALESCE(SUM(l.debit_cents), 0) <> e.total_cents LIMIT 1`, []);
  if (totals) problems.push('An entry total does not match its lines');

  const inventoryGl = await accountBalance(db, 'inventory');
  const [stock] = await db.all('SELECT COALESCE(SUM(stock_value_cents), 0) AS v FROM products', []);
  if (inventoryGl !== stock.v) problems.push(`Inventory account ${inventoryGl} differs from stock value ${stock.v}`);

  // Customers: receivable minus deposits must equal what the sales say is owed
  const receivable = await accountBalance(db, 'receivable');
  const deposits = await accountBalance(db, 'customer_deposits');
  const [opening] = await db.all(
    `SELECT COALESCE(SUM(l.debit_cents) - SUM(l.credit_cents), 0) AS v FROM fin_journal_lines l
     JOIN fin_journal_entries e ON e.id = l.entry_id JOIN fin_accounts a ON a.id = l.account_id
     WHERE e.source_type = 'opening' AND a.role IN ('receivable', 'customer_deposits')`, []);
  const [sales] = await db.all(
    `SELECT COALESCE(SUM(CASE WHEN status = 'delivered' THEN total_cents - returned_cents ELSE 0 END) - SUM(paid_cents), 0) AS v FROM fin_sales`, []);
  if (receivable - deposits - opening.v !== sales.v) {
    problems.push(`Customer balances in the ledger (${receivable - deposits - opening.v}) differ from sales (${sales.v})`);
  }
  const [dupes] = await db.all('SELECT COUNT(*) AS n FROM fin_guard', []);
  if (dupes.n) problems.push('Guard table is not empty');
  return { ok: problems.length === 0, problems };
}
