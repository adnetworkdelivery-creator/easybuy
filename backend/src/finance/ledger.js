// Double-entry engine. Builds the SQL statements for one journal entry so the
// caller can put them in the same D1 batch (one transaction) as the document
// that caused it. Nothing here touches the database directly.
//
// Statement format everywhere in the finance module: { sql, params }.
// The D1 adapter turns them into env.DB.prepare(sql).bind(...params).

import { FinanceError, assertCents, assertDate, sumCents } from './money.js';

export const SOURCE_TYPES = [
  'sale', 'sale_payment', 'sale_return', 'expense', 'purchase', 'supplier_payment',
  'stock_adjustment', 'opening', 'owner', 'transfer', 'manual', 'reversal',
];

// A statement that aborts the whole batch when `condition` (SQL) is true:
// fin_guard.ok is NOT NULL, so inserting NULL fails and D1 rolls back.
export const guard = (conditionSql, params = []) => ({
  sql: `INSERT INTO fin_guard (ok) SELECT NULL WHERE ${conditionSql}`,
  params,
});

// Aborts the batch if the previous UPDATE changed no row (optimistic lock).
export const guardChanged = () => ({ sql: 'INSERT INTO fin_guard (ok) SELECT NULL WHERE changes() = 0', params: [] });

// accounts: { byRole: Map(role -> row), byId: Map(id -> row) }
export function resolveAccount(accounts, ref) {
  const row = typeof ref === 'number' ? accounts.byId.get(ref) : accounts.byRole.get(ref);
  if (!row) throw new FinanceError(`Unknown account "${ref}".`, 'unknown_account');
  if (!row.is_active) throw new FinanceError(`Account ${row.code} ${row.name} is inactive.`, 'inactive_account');
  return row;
}

// Checks and normalises an entry. Lines: { account, debit?, credit?, customerId?, supplierId?, productId?, memo? }
// Zero lines are dropped; every remaining line has exactly one positive side.
export function normaliseEntry(accounts, entry) {
  const { date, description, sourceType, key, createdBy } = entry;
  assertDate(date, 'Entry date');
  if (!SOURCE_TYPES.includes(sourceType)) throw new FinanceError(`Unknown source "${sourceType}".`);
  if (typeof description !== 'string' || !description.trim() || description.length > 200) {
    throw new FinanceError('An entry needs a description (up to 200 characters).');
  }
  if (typeof key !== 'string' || key.length < 3 || key.length > 120) throw new FinanceError('An entry needs an idempotency key.');
  if (typeof createdBy !== 'string' || !createdBy) throw new FinanceError('An entry needs its author.');

  const lines = [];
  for (const line of entry.lines) {
    const debit = line.debit ?? 0;
    const credit = line.credit ?? 0;
    assertCents(debit, 'Debit');
    assertCents(credit, 'Credit');
    if (debit > 0 && credit > 0) throw new FinanceError('A line can be a debit or a credit, not both.');
    if (debit === 0 && credit === 0) continue;
    const account = resolveAccount(accounts, line.account);
    lines.push({
      accountId: account.id,
      debit,
      credit,
      customerId: line.customerId ?? null,
      supplierId: line.supplierId ?? null,
      productId: line.productId ?? null,
      memo: line.memo ?? null,
    });
  }
  const debits = sumCents(lines.map((l) => l.debit));
  const credits = sumCents(lines.map((l) => l.credit));
  if (lines.length < 2) throw new FinanceError('An entry needs at least one debit and one credit.', 'unbalanced');
  if (debits !== credits) {
    throw new FinanceError(`Debits (${debits}) and credits (${credits}) must be equal.`, 'unbalanced');
  }
  return { ...entry, lines, total: debits };
}

// SQL for one entry: header, lines, then the safety guards.
export function entryStatements(accounts, rawEntry) {
  const e = normaliseEntry(accounts, rawEntry);
  const year = Number(e.date.slice(0, 4));
  const entryId = '(SELECT id FROM fin_journal_entries WHERE idempotency_key = ?)';
  const statements = [
    {
      sql: `INSERT INTO fin_journal_entries
              (year, seq, entry_date, description, source_type, source_id, idempotency_key, reverses_id, total_cents, memo, created_by)
            VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM fin_journal_entries WHERE year = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [year, year, e.date, e.description.trim(), e.sourceType, e.sourceId ?? null, e.key,
        e.reversesId ?? null, e.total, e.memo ?? null, e.createdBy],
    },
    ...e.lines.map((l, i) => ({
      sql: `INSERT INTO fin_journal_lines
              (entry_id, line_no, account_id, debit_cents, credit_cents, entry_date, customer_id, supplier_id, product_id, memo)
            VALUES (${entryId}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [e.key, i + 1, l.accountId, l.debit, l.credit, e.date, l.customerId, l.supplierId, l.productId, l.memo],
    })),
    // Belt and braces: the database itself refuses an unbalanced entry
    guard(
      `(SELECT SUM(debit_cents) - SUM(credit_cents) FROM fin_journal_lines WHERE entry_id = ${entryId}) <> 0`,
      [e.key],
    ),
    // Closed periods can't receive entries
    guard(
      "EXISTS (SELECT 1 FROM settings WHERE key = 'fin_locked_through' AND value <> '' AND ? <= value)",
      [e.date],
    ),
  ];
  return { entry: e, statements };
}

// Mirror image of a posted entry. `original` is { id, entry_date, description, lines: [...] }
// with lines as stored (account_id, debit_cents, credit_cents, customer_id, supplier_id, product_id).
export function reversalEntry(original, { date, key, createdBy, reason }) {
  if (!reason || !String(reason).trim()) throw new FinanceError('A reversal needs a reason.', 'reason_required');
  return {
    date,
    description: `Reversal of ${original.entry_no ?? `entry ${original.id}`}: ${String(reason).trim()}`.slice(0, 200),
    sourceType: 'reversal',
    sourceId: original.id,
    reversesId: original.id,
    key,
    createdBy,
    memo: original.description,
    lines: original.lines.map((l) => ({
      account: l.account_id,
      debit: l.credit_cents,
      credit: l.debit_cents,
      customerId: l.customer_id,
      supplierId: l.supplier_id,
      productId: l.product_id,
      memo: l.memo,
    })),
  };
}

export async function loadAccounts(db) {
  const rows = await db.all('SELECT id, code, name, type, role, money_kind, is_active FROM fin_accounts', []);
  return {
    byId: new Map(rows.map((r) => [r.id, r])),
    byRole: new Map(rows.filter((r) => r.role).map((r) => [r.role, r])),
    rows,
  };
}
