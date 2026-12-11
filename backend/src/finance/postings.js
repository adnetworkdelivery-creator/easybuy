// Posting rules: which accounts each business event debits and credits.
// Each function returns entry lines only; ledger.js validates and writes them.
// Account references are roles (see fin_accounts.role) or account ids.

import { FinanceError, sumCents } from './money.js';

// Sale delivered: revenue, VAT, cost of goods, and any deposits already paid.
// sale: { customerId, total, revenue, deliveryRevenue, tax, depositApplied }
// costLines: [{ productId, cost }] for stock-tracked products
export function saleDelivered(sale, costLines) {
  const c = sale.customerId ?? null;
  return [
    { account: 'receivable', debit: sale.total, customerId: c },
    { account: 'sales', credit: sale.revenue, customerId: c },
    { account: 'delivery_income', credit: sale.deliveryRevenue, customerId: c },
    { account: 'vat', credit: sale.tax },
    ...costLines.flatMap((l) => [
      { account: 'cogs', debit: l.cost, productId: l.productId },
      { account: 'inventory', credit: l.cost, productId: l.productId },
    ]),
    // Money received before delivery was held as a deposit; it now settles the receivable
    { account: 'customer_deposits', debit: sale.depositApplied ?? 0, customerId: c },
    { account: 'receivable', credit: sale.depositApplied ?? 0, customerId: c },
  ];
}

// Money in from a customer. toReceivable + toDeposit = amount.
// toReceivable: settles a delivered sale; toDeposit: before delivery, or overpayment.
export function customerPaymentIn({ moneyAccountId, customerId, toReceivable, toDeposit }) {
  return [
    { account: moneyAccountId, debit: toReceivable + toDeposit, customerId },
    { account: 'receivable', credit: toReceivable, customerId },
    { account: 'customer_deposits', credit: toDeposit, customerId },
  ];
}

// Money back to a customer (refund). fromReceivable: credit created by a return;
// fromDeposit: deposit on an order that was cancelled or overpaid.
export function customerRefund({ moneyAccountId, customerId, fromReceivable, fromDeposit }) {
  return [
    { account: 'receivable', debit: fromReceivable, customerId },
    { account: 'customer_deposits', debit: fromDeposit, customerId },
    { account: moneyAccountId, credit: fromReceivable + fromDeposit, customerId },
  ];
}

// Goods returned after delivery. credit: amount owed back to the customer (incl. VAT);
// creditTax: VAT inside it; lines: [{ productId, cost, condition: 'restock'|'damaged' }]
export function saleReturn({ customerId, credit, creditTax }, lines) {
  return [
    { account: 'sales_returns', debit: credit - creditTax, customerId },
    { account: 'vat', debit: creditTax },
    { account: 'receivable', credit, customerId },
    ...lines.flatMap((l) => [
      { account: l.condition === 'restock' ? 'inventory' : 'stock_loss', debit: l.cost, productId: l.productId },
      { account: 'cogs', credit: l.cost, productId: l.productId },
    ]),
  ];
}

// Expense. paid -> from a money account; unpaid -> owed to the supplier.
export function expense({ expenseAccountId, amount, tax, paid, moneyAccountId, supplierId }) {
  if (tax >= amount) throw new FinanceError('VAT must be less than the amount.');
  return [
    { account: expenseAccountId, debit: amount - tax, supplierId: supplierId ?? null },
    { account: 'vat', debit: tax },
    paid
      ? { account: moneyAccountId, credit: amount, supplierId: supplierId ?? null }
      : { account: 'payable', credit: amount, supplierId },
  ];
}

// Supplier invoice. stockLines: [{ productId, value }]; otherLines: [{ accountId, value }]
export function purchase({ supplierId, total, tax }, stockLines, otherLines = []) {
  const lines = [
    ...stockLines.map((l) => ({ account: 'inventory', debit: l.value, productId: l.productId, supplierId })),
    ...otherLines.map((l) => ({ account: l.accountId, debit: l.value, supplierId })),
    { account: 'vat', debit: tax },
    { account: 'payable', credit: total, supplierId },
  ];
  const debits = sumCents(lines.map((l) => l.debit ?? 0));
  if (debits !== total) throw new FinanceError('Purchase lines and VAT must add up to the invoice total.');
  return lines;
}

export function supplierPayment({ supplierId, amount, moneyAccountId }) {
  return [
    { account: 'payable', debit: amount, supplierId },
    { account: moneyAccountId, credit: amount, supplierId },
  ];
}

// Stock count difference. qtyChange < 0: missing/damaged (a loss); > 0: found.
export function stockAdjustment({ productId, value, direction }) {
  return direction === 'out'
    ? [
      { account: 'stock_loss', debit: value, productId },
      { account: 'inventory', credit: value, productId },
    ]
    : [
      { account: 'inventory', debit: value, productId },
      { account: 'stock_loss', credit: value, productId },
    ];
}

// Owner puts money in (capital) or takes money out (drawings)
export function ownerMoney({ kind, amount, moneyAccountId }) {
  return kind === 'contribution'
    ? [{ account: moneyAccountId, debit: amount }, { account: 'capital', credit: amount }]
    : [{ account: 'drawings', debit: amount }, { account: moneyAccountId, credit: amount }];
}

export function transfer({ fromAccountId, toAccountId, amount }) {
  if (fromAccountId === toAccountId) throw new FinanceError('Choose two different accounts.');
  return [{ account: toAccountId, debit: amount }, { account: fromAccountId, credit: amount }];
}

// Opening balances: lines as given, the difference goes to Opening balance equity.
export function openingBalances(lines) {
  const debits = sumCents(lines.map((l) => l.debit ?? 0));
  const credits = sumCents(lines.map((l) => l.credit ?? 0));
  const diff = debits - credits;
  return [
    ...lines,
    diff > 0 ? { account: 'opening_balance', credit: diff } : { account: 'opening_balance', debit: -diff },
  ];
}
