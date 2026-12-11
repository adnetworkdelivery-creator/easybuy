-- Easy Buy finance module, part 1: accounts, ledger, customers, suppliers,
-- sales, payments, returns, expenses, purchases, stock, audit log.
--
-- Conventions (same as 0001-0008):
--   * money is INTEGER cents of MUR; quantities are INTEGER units
--   * dates are 'YYYY-MM-DD' in Mauritius time; timestamps are ISO-8601 UTC text
--   * booleans are 0/1; no triggers; no BEGIN/COMMIT (D1 runs each file atomically)
--   * updated_at is set by the Worker
--
-- Integrity model:
--   * Every financial event writes its document rows, its stock rows and its
--     journal entry in ONE D1 batch (a single transaction).
--   * The last statements of every batch insert into fin_guard only when a rule
--     is broken (unbalanced entry, locked period, negative stock). fin_guard.ok
--     is NOT NULL and the insert supplies NULL, so a broken rule aborts the whole
--     batch. fin_guard therefore always stays empty.
--   * Posted journal entries are never updated or deleted by the application;
--     corrections are reversal entries (reverses_id).
--   * idempotency_key is UNIQUE everywhere, so a double click or a network retry
--     can never post the same event twice.

CREATE TABLE fin_guard (
  ok INTEGER NOT NULL
);

-- ---------------------------------------------------------------------------
-- Chart of accounts
-- ---------------------------------------------------------------------------
CREATE TABLE fin_accounts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT    NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 10 AND code NOT GLOB '*[^0-9A-Z-]*'),
  name        TEXT    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  type        TEXT    NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
  -- System role used by the posting rules (NULL for ordinary accounts).
  -- Roles are unique so the engine always finds exactly one control account.
  role        TEXT    UNIQUE CHECK (role IS NULL OR role IN (
                'cash', 'receivable', 'inventory', 'payable', 'customer_deposits', 'vat',
                'capital', 'drawings', 'retained_earnings', 'opening_balance',
                'sales', 'delivery_income', 'sales_returns', 'other_income',
                'cogs', 'stock_loss', 'rounding')),
  -- cash: notes and coins; bank: a bank account; wallet: Juice, my.t money...
  money_kind  TEXT    CHECK (money_kind IS NULL OR money_kind IN ('cash', 'bank', 'wallet')),
  is_system   INTEGER NOT NULL DEFAULT 0 CHECK (is_system IN (0, 1)),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_fin_accounts_type ON fin_accounts (type, is_active, code);

INSERT INTO fin_accounts (code, name, type, role, money_kind, is_system, sort_order) VALUES
  ('1000', 'Cash on hand',                         'asset',     'cash',              'cash',   1, 10),
  ('1010', 'Bank account',                         'asset',     NULL,                'bank',   0, 20),
  ('1020', 'Juice / mobile wallet',                'asset',     NULL,                'wallet', 0, 30),
  ('1100', 'Accounts receivable (customers)',      'asset',     'receivable',        NULL,     1, 40),
  ('1200', 'Inventory',                            'asset',     'inventory',         NULL,     1, 50),
  ('1300', 'Supplier advances',                    'asset',     NULL,                NULL,     0, 60),
  ('1500', 'Equipment',                            'asset',     NULL,                NULL,     0, 70),
  ('2000', 'Accounts payable (suppliers)',         'liability', 'payable',           NULL,     1, 100),
  ('2100', 'Customer deposits and credits',        'liability', 'customer_deposits', NULL,     1, 110),
  ('2200', 'VAT control',                          'liability', 'vat',               NULL,     1, 120),
  ('2300', 'Owner loans',                          'liability', NULL,                NULL,     0, 130),
  ('3000', 'Owner''s capital',                     'equity',    'capital',           NULL,     1, 200),
  ('3100', 'Owner''s drawings',                    'equity',    'drawings',          NULL,     1, 210),
  ('3200', 'Retained earnings',                    'equity',    'retained_earnings', NULL,     1, 220),
  ('3900', 'Opening balance equity',               'equity',    'opening_balance',   NULL,     1, 230),
  ('4000', 'Sales revenue',                        'income',    'sales',             NULL,     1, 300),
  ('4010', 'Delivery income',                      'income',    'delivery_income',   NULL,     1, 310),
  ('4090', 'Sales returns',                        'income',    'sales_returns',     NULL,     1, 320),
  ('4900', 'Other income',                         'income',    'other_income',      NULL,     1, 330),
  ('5000', 'Cost of goods sold',                   'expense',   'cogs',              NULL,     1, 400),
  ('5100', 'Stock losses (damaged, missing)',      'expense',   'stock_loss',        NULL,     1, 410),
  ('6000', 'Advertising and marketing',            'expense',   NULL,                NULL,     0, 500),
  ('6100', 'Delivery and transportation',          'expense',   NULL,                NULL,     0, 510),
  ('6200', 'Packaging',                            'expense',   NULL,                NULL,     0, 520),
  ('6300', 'Rent',                                 'expense',   NULL,                NULL,     0, 530),
  ('6400', 'Internet and telephone',               'expense',   NULL,                NULL,     0, 540),
  ('6500', 'Salaries',                             'expense',   NULL,                NULL,     0, 550),
  ('6600', 'Utilities',                            'expense',   NULL,                NULL,     0, 560),
  ('6700', 'Office expenses',                      'expense',   NULL,                NULL,     0, 570),
  ('6800', 'Bank charges',                         'expense',   NULL,                NULL,     0, 580),
  ('6900', 'Other expenses',                       'expense',   NULL,                NULL,     0, 590),
  ('6990', 'Rounding differences',                 'expense',   'rounding',          NULL,     1, 599);

-- ---------------------------------------------------------------------------
-- General ledger
-- ---------------------------------------------------------------------------
CREATE TABLE fin_journal_entries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  -- J-2026-0001: year of entry_date and a number that restarts each year
  year             INTEGER NOT NULL,
  seq              INTEGER NOT NULL CHECK (seq >= 1),
  entry_date       TEXT    NOT NULL CHECK (length(entry_date) = 10 AND entry_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  description      TEXT    NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 200),
  -- What created the entry. 'manual' is a journal typed by the accountant.
  source_type      TEXT    NOT NULL CHECK (source_type IN (
                     'sale', 'sale_payment', 'sale_return', 'expense', 'purchase', 'supplier_payment',
                     'stock_adjustment', 'opening', 'owner', 'transfer', 'manual', 'reversal')),
  source_id        INTEGER,
  -- One key per business event (e.g. 'sale:12:v1:deliver'): the same event can't post twice
  idempotency_key  TEXT    NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 3 AND 120),
  -- A reversal points at the entry it cancels; each entry can be reversed only once
  reverses_id      INTEGER UNIQUE REFERENCES fin_journal_entries (id) ON DELETE RESTRICT,
  total_cents      INTEGER NOT NULL CHECK (typeof(total_cents) = 'integer' AND total_cents > 0),
  memo             TEXT    CHECK (memo IS NULL OR length(memo) <= 500),
  created_by       TEXT    NOT NULL CHECK (length(created_by) BETWEEN 1 AND 50),
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  UNIQUE (year, seq)
);
CREATE INDEX idx_fin_entries_date   ON fin_journal_entries (entry_date, id);
CREATE INDEX idx_fin_entries_source ON fin_journal_entries (source_type, source_id);

CREATE TABLE fin_journal_lines (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id       INTEGER NOT NULL REFERENCES fin_journal_entries (id) ON DELETE RESTRICT,
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  account_id     INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  -- Exactly one side is positive
  debit_cents    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(debit_cents) = 'integer' AND debit_cents >= 0),
  credit_cents   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(credit_cents) = 'integer' AND credit_cents >= 0),
  -- Copied from the entry so reports filter by date without a join
  entry_date     TEXT    NOT NULL,
  -- Sub-ledger links (customer statements, supplier statements, product margins)
  customer_id    INTEGER REFERENCES fin_customers (id) ON DELETE RESTRICT,
  supplier_id    INTEGER REFERENCES fin_suppliers (id) ON DELETE RESTRICT,
  product_id     INTEGER REFERENCES products (id) ON DELETE RESTRICT,
  memo           TEXT    CHECK (memo IS NULL OR length(memo) <= 200),
  -- Set when ticked off on a bank reconciliation
  reconciliation_id INTEGER REFERENCES fin_reconciliations (id) ON DELETE RESTRICT,
  CHECK ((debit_cents > 0 AND credit_cents = 0) OR (credit_cents > 0 AND debit_cents = 0)),
  UNIQUE (entry_id, line_no)
);
CREATE INDEX idx_fin_lines_account  ON fin_journal_lines (account_id, entry_date);
CREATE INDEX idx_fin_lines_customer ON fin_journal_lines (customer_id, entry_date) WHERE customer_id IS NOT NULL;
CREATE INDEX idx_fin_lines_supplier ON fin_journal_lines (supplier_id, entry_date) WHERE supplier_id IS NOT NULL;
CREATE INDEX idx_fin_lines_product  ON fin_journal_lines (product_id, entry_date) WHERE product_id IS NOT NULL;
CREATE INDEX idx_fin_lines_entry    ON fin_journal_lines (entry_id);

CREATE TABLE fin_reconciliations (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id               INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  statement_date           TEXT    NOT NULL CHECK (length(statement_date) = 10),
  statement_balance_cents  INTEGER NOT NULL CHECK (typeof(statement_balance_cents) = 'integer'),
  status                   TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed')),
  completed_at             TEXT,
  created_at               TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_fin_reconciliations_account ON fin_reconciliations (account_id, statement_date);

-- ---------------------------------------------------------------------------
-- People
-- ---------------------------------------------------------------------------
CREATE TABLE fin_customers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 80),
  -- WhatsApp number, digits only with country code (same rule as receipts)
  phone       TEXT    UNIQUE CHECK (phone IS NULL OR (length(phone) BETWEEN 10 AND 15 AND phone NOT GLOB '*[^0-9]*')),
  area        TEXT    CHECK (area IS NULL OR length(area) <= 120),
  notes       TEXT    CHECK (notes IS NULL OR length(notes) <= 1000),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_fin_customers_name ON fin_customers (name COLLATE NOCASE);

CREATE TABLE fin_suppliers (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) BETWEEN 1 AND 100),
  contact     TEXT    CHECK (contact IS NULL OR length(contact) <= 80),
  phone       TEXT    CHECK (phone IS NULL OR (length(phone) BETWEEN 7 AND 15 AND phone NOT GLOB '*[^0-9]*')),
  email       TEXT    CHECK (email IS NULL OR (length(email) <= 120 AND email LIKE '%_@_%')),
  address     TEXT    CHECK (address IS NULL OR length(address) <= 300),
  -- Business Registration Number and VAT number, if the supplier has them
  brn         TEXT    CHECK (brn IS NULL OR length(brn) <= 30),
  vat_number  TEXT    CHECK (vat_number IS NULL OR length(vat_number) <= 30),
  notes       TEXT    CHECK (notes IS NULL OR length(notes) <= 1000),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at  TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

-- ---------------------------------------------------------------------------
-- Payment methods (configurable) - each one pays into or out of a money account
-- ---------------------------------------------------------------------------
CREATE TABLE fin_payment_methods (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) BETWEEN 1 AND 40),
  account_id  INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order  INTEGER NOT NULL DEFAULT 0
);
INSERT INTO fin_payment_methods (name, account_id, sort_order) VALUES
  ('Cash',          (SELECT id FROM fin_accounts WHERE code = '1000'), 10),
  ('Bank transfer', (SELECT id FROM fin_accounts WHERE code = '1010'), 20),
  ('Juice',         (SELECT id FROM fin_accounts WHERE code = '1020'), 30),
  ('Other',         (SELECT id FROM fin_accounts WHERE code = '1000'), 90);

-- ---------------------------------------------------------------------------
-- Products: stock quantity and value (moving weighted average)
-- ---------------------------------------------------------------------------
-- stock_value_cents is kept exactly, and the average cost is
-- stock_value_cents / qty_on_hand. Taking stock out costs
-- round(value * qty_out / qty_on_hand), and the last unit takes whatever value
-- is left, so the Inventory account always equals the sum of stock values.
ALTER TABLE products ADD COLUMN sku TEXT CHECK (sku IS NULL OR length(sku) BETWEEN 1 AND 40);
ALTER TABLE products ADD COLUMN track_stock INTEGER NOT NULL DEFAULT 0 CHECK (track_stock IN (0, 1));
ALTER TABLE products ADD COLUMN qty_on_hand INTEGER NOT NULL DEFAULT 0 CHECK (typeof(qty_on_hand) = 'integer');
ALTER TABLE products ADD COLUMN stock_value_cents INTEGER NOT NULL DEFAULT 0 CHECK (typeof(stock_value_cents) = 'integer');
ALTER TABLE products ADD COLUMN reorder_level INTEGER CHECK (reorder_level IS NULL OR reorder_level >= 0);
-- VAT class (only used when VAT registration is switched on)
ALTER TABLE products ADD COLUMN tax_class TEXT NOT NULL DEFAULT 'standard'
  CHECK (tax_class IN ('standard', 'zero', 'exempt', 'out_of_scope'));
CREATE UNIQUE INDEX idx_products_sku ON products (sku) WHERE sku IS NOT NULL;

CREATE TABLE fin_stock_movements (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id        INTEGER NOT NULL REFERENCES products (id) ON DELETE RESTRICT,
  movement_date     TEXT    NOT NULL CHECK (length(movement_date) = 10),
  kind              TEXT    NOT NULL CHECK (kind IN (
                      'opening', 'purchase', 'purchase_return', 'sale', 'sale_return',
                      'adjustment_in', 'adjustment_out', 'damaged', 'reversal')),
  qty_change        INTEGER NOT NULL CHECK (typeof(qty_change) = 'integer' AND qty_change <> 0),
  -- Value moved, signed like qty_change (cost, never selling price)
  value_change_cents INTEGER NOT NULL CHECK (typeof(value_change_cents) = 'integer'),
  qty_after         INTEGER NOT NULL,
  value_after_cents INTEGER NOT NULL,
  source_type       TEXT    NOT NULL,
  source_id         INTEGER,
  entry_id          INTEGER REFERENCES fin_journal_entries (id) ON DELETE RESTRICT,
  note              TEXT    CHECK (note IS NULL OR length(note) <= 200),
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_fin_stock_product ON fin_stock_movements (product_id, movement_date, id);
CREATE INDEX idx_fin_stock_source  ON fin_stock_movements (source_type, source_id);

-- ---------------------------------------------------------------------------
-- Sales
-- ---------------------------------------------------------------------------
CREATE TABLE fin_sales (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  -- S-2026-0001
  year                  INTEGER NOT NULL,
  seq                   INTEGER NOT NULL CHECK (seq >= 1),
  sale_date             TEXT    NOT NULL CHECK (length(sale_date) = 10),
  customer_id           INTEGER REFERENCES fin_customers (id) ON DELETE RESTRICT,
  -- draft: being typed; confirmed: agreed on WhatsApp, not delivered (no revenue yet);
  -- delivered: revenue and cost recognised; cancelled: never delivered, nothing in the books
  status                TEXT    NOT NULL DEFAULT 'confirmed'
                                CHECK (status IN ('draft', 'confirmed', 'delivered', 'cancelled')),
  delivered_on          TEXT    CHECK (delivered_on IS NULL OR length(delivered_on) = 10),
  -- Totals, all in cents. total = gross - line discounts - order discount + delivery (+ VAT when exclusive)
  gross_cents           INTEGER NOT NULL DEFAULT 0 CHECK (gross_cents >= 0),
  line_discount_cents   INTEGER NOT NULL DEFAULT 0 CHECK (line_discount_cents >= 0),
  order_discount_cents  INTEGER NOT NULL DEFAULT 0 CHECK (order_discount_cents >= 0),
  delivery_cents        INTEGER NOT NULL DEFAULT 0 CHECK (delivery_cents >= 0),
  tax_cents             INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents           INTEGER NOT NULL DEFAULT 0 CHECK (total_cents >= 0),
  -- Cost of the goods, frozen when delivered (0 before)
  cost_cents            INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  -- Kept in step by the Worker from payments and returns (for fast lists)
  paid_cents            INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  returned_cents        INTEGER NOT NULL DEFAULT 0 CHECK (returned_cents >= 0),
  -- Tax settings in force for this sale (copied, so later setting changes don't alter it)
  tax_mode              TEXT    NOT NULL DEFAULT 'none' CHECK (tax_mode IN ('none', 'inclusive', 'exclusive')),
  tax_rate_bp           INTEGER NOT NULL DEFAULT 0 CHECK (tax_rate_bp BETWEEN 0 AND 10000),
  notes                 TEXT    CHECK (notes IS NULL OR length(notes) <= 1000),
  cancel_reason         TEXT    CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 200),
  -- Optional link to the customer receipt (EB-YYYY-NNNN) issued for this sale
  receipt_id            INTEGER UNIQUE REFERENCES receipts (id) ON DELETE RESTRICT,
  -- Bumped on every edit; part of the journal idempotency keys
  version               INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  idempotency_key       TEXT    NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 80),
  created_by            TEXT    NOT NULL,
  created_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at            TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (status <> 'delivered' OR delivered_on IS NOT NULL),
  UNIQUE (year, seq)
);
CREATE INDEX idx_fin_sales_date     ON fin_sales (sale_date, id);
CREATE INDEX idx_fin_sales_customer ON fin_sales (customer_id, sale_date);
CREATE INDEX idx_fin_sales_status   ON fin_sales (status, sale_date);

CREATE TABLE fin_sale_lines (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id           INTEGER NOT NULL REFERENCES fin_sales (id) ON DELETE CASCADE,
  line_no           INTEGER NOT NULL CHECK (line_no >= 1),
  product_id        INTEGER REFERENCES products (id) ON DELETE RESTRICT,
  description       TEXT    NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 160),
  colour            TEXT    CHECK (colour IS NULL OR length(colour) <= 40),
  qty               INTEGER NOT NULL CHECK (typeof(qty) = 'integer' AND qty BETWEEN 1 AND 100000),
  unit_price_cents  INTEGER NOT NULL CHECK (typeof(unit_price_cents) = 'integer' AND unit_price_cents >= 0),
  discount_cents    INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  tax_class         TEXT    NOT NULL DEFAULT 'standard' CHECK (tax_class IN ('standard', 'zero', 'exempt', 'out_of_scope')),
  -- What the customer pays for the line after line and order discounts
  -- (VAT included when prices include VAT, excluded when VAT is added on top)
  amount_cents      INTEGER NOT NULL CHECK (amount_cents >= 0),
  tax_cents         INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  -- Total cost of the line, frozen at delivery from the product's average cost;
  -- never rewritten afterwards, so later purchase prices don't change past profit
  cost_cents        INTEGER NOT NULL DEFAULT 0 CHECK (cost_cents >= 0),
  qty_returned      INTEGER NOT NULL DEFAULT 0 CHECK (qty_returned >= 0),
  CHECK (discount_cents <= qty * unit_price_cents),
  CHECK (qty_returned <= qty),
  UNIQUE (sale_id, line_no)
);
CREATE INDEX idx_fin_sale_lines_product ON fin_sale_lines (product_id) WHERE product_id IS NOT NULL;

-- Money from customers (direction 'in') and refunds to customers ('out')
CREATE TABLE fin_customer_payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  direction        TEXT    NOT NULL DEFAULT 'in' CHECK (direction IN ('in', 'out')),
  customer_id      INTEGER REFERENCES fin_customers (id) ON DELETE RESTRICT,
  sale_id          INTEGER REFERENCES fin_sales (id) ON DELETE RESTRICT,
  paid_on          TEXT    NOT NULL CHECK (length(paid_on) = 10),
  amount_cents     INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer' AND amount_cents > 0),
  method_id        INTEGER NOT NULL REFERENCES fin_payment_methods (id) ON DELETE RESTRICT,
  account_id       INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  reference        TEXT    CHECK (reference IS NULL OR length(reference) <= 80),
  notes            TEXT    CHECK (notes IS NULL OR length(notes) <= 300),
  status           TEXT    NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'voided')),
  void_reason      TEXT    CHECK (void_reason IS NULL OR length(void_reason) <= 200),
  idempotency_key  TEXT    NOT NULL UNIQUE,
  created_by       TEXT    NOT NULL,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  voided_at        TEXT
);
CREATE INDEX idx_fin_cpay_sale     ON fin_customer_payments (sale_id);
CREATE INDEX idx_fin_cpay_customer ON fin_customer_payments (customer_id, paid_on);
CREATE INDEX idx_fin_cpay_date     ON fin_customer_payments (paid_on, id);

CREATE TABLE fin_sale_returns (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id          INTEGER NOT NULL REFERENCES fin_sales (id) ON DELETE RESTRICT,
  return_date      TEXT    NOT NULL CHECK (length(return_date) = 10),
  reason           TEXT    NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 200),
  -- Amount credited to the customer (revenue reversed)
  credit_cents     INTEGER NOT NULL CHECK (credit_cents >= 0),
  -- Cost of the goods coming back
  cost_cents       INTEGER NOT NULL CHECK (cost_cents >= 0),
  idempotency_key  TEXT    NOT NULL UNIQUE,
  created_by       TEXT    NOT NULL,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
CREATE INDEX idx_fin_returns_sale ON fin_sale_returns (sale_id);

CREATE TABLE fin_sale_return_lines (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  return_id      INTEGER NOT NULL REFERENCES fin_sale_returns (id) ON DELETE CASCADE,
  sale_line_id   INTEGER NOT NULL REFERENCES fin_sale_lines (id) ON DELETE RESTRICT,
  qty            INTEGER NOT NULL CHECK (qty >= 1),
  -- restock: back on the shelf at its original cost; damaged: written off as a stock loss
  condition      TEXT    NOT NULL CHECK (condition IN ('restock', 'damaged')),
  credit_cents   INTEGER NOT NULL CHECK (credit_cents >= 0),
  cost_cents     INTEGER NOT NULL CHECK (cost_cents >= 0)
);

-- ---------------------------------------------------------------------------
-- Expenses
-- ---------------------------------------------------------------------------
CREATE TABLE fin_expense_categories (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT    NOT NULL UNIQUE COLLATE NOCASE CHECK (length(trim(name)) BETWEEN 1 AND 60),
  account_id  INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  tax_class   TEXT    NOT NULL DEFAULT 'standard' CHECK (tax_class IN ('standard', 'zero', 'exempt', 'out_of_scope')),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  sort_order  INTEGER NOT NULL DEFAULT 0
);
INSERT INTO fin_expense_categories (name, account_id, sort_order, tax_class) VALUES
  ('Advertising and marketing',   (SELECT id FROM fin_accounts WHERE code = '6000'), 10, 'standard'),
  ('Delivery and transportation', (SELECT id FROM fin_accounts WHERE code = '6100'), 20, 'standard'),
  ('Packaging',                   (SELECT id FROM fin_accounts WHERE code = '6200'), 30, 'standard'),
  ('Rent',                        (SELECT id FROM fin_accounts WHERE code = '6300'), 40, 'standard'),
  ('Internet and telephone',      (SELECT id FROM fin_accounts WHERE code = '6400'), 50, 'standard'),
  ('Salaries',                    (SELECT id FROM fin_accounts WHERE code = '6500'), 60, 'out_of_scope'),
  ('Utilities',                   (SELECT id FROM fin_accounts WHERE code = '6600'), 70, 'standard'),
  ('Office expenses',             (SELECT id FROM fin_accounts WHERE code = '6700'), 80, 'standard'),
  ('Bank charges',                (SELECT id FROM fin_accounts WHERE code = '6800'), 90, 'exempt'),
  ('Other expenses',              (SELECT id FROM fin_accounts WHERE code = '6900'), 100, 'standard');

CREATE TABLE fin_recurring_expenses (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  category_id   INTEGER NOT NULL REFERENCES fin_expense_categories (id) ON DELETE RESTRICT,
  description   TEXT    NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 200),
  payee         TEXT    CHECK (payee IS NULL OR length(payee) <= 100),
  supplier_id   INTEGER REFERENCES fin_suppliers (id) ON DELETE RESTRICT,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  method_id     INTEGER REFERENCES fin_payment_methods (id) ON DELETE RESTRICT,
  frequency     TEXT    NOT NULL CHECK (frequency IN ('weekly', 'monthly', 'quarterly', 'yearly')),
  next_due_on   TEXT    NOT NULL CHECK (length(next_due_on) = 10),
  ends_on       TEXT    CHECK (ends_on IS NULL OR length(ends_on) = 10),
  is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at    TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);

CREATE TABLE fin_expenses (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  -- E-2026-0001
  year             INTEGER NOT NULL,
  seq              INTEGER NOT NULL CHECK (seq >= 1),
  expense_date     TEXT    NOT NULL CHECK (length(expense_date) = 10),
  category_id      INTEGER NOT NULL REFERENCES fin_expense_categories (id) ON DELETE RESTRICT,
  description      TEXT    NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 200),
  payee            TEXT    CHECK (payee IS NULL OR length(payee) <= 100),
  supplier_id      INTEGER REFERENCES fin_suppliers (id) ON DELETE RESTRICT,
  -- amount_cents is what was paid in total; tax_cents is the claimable VAT inside it (0 if not registered)
  amount_cents     INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer' AND amount_cents > 0),
  tax_cents        INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0 AND tax_cents < amount_cents),
  -- paid: settled from account_id; unpaid: owed to the supplier (accounts payable)
  status           TEXT    NOT NULL CHECK (status IN ('paid', 'unpaid', 'voided')),
  method_id        INTEGER REFERENCES fin_payment_methods (id) ON DELETE RESTRICT,
  account_id       INTEGER REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  -- Private R2 object key of the receipt/invoice photo or PDF
  attachment_key   TEXT    CHECK (attachment_key IS NULL OR length(attachment_key) <= 200),
  notes            TEXT    CHECK (notes IS NULL OR length(notes) <= 1000),
  recurring_id     INTEGER REFERENCES fin_recurring_expenses (id) ON DELETE SET NULL,
  void_reason      TEXT    CHECK (void_reason IS NULL OR length(void_reason) <= 200),
  idempotency_key  TEXT    NOT NULL UNIQUE,
  created_by       TEXT    NOT NULL,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (status <> 'paid' OR account_id IS NOT NULL),
  CHECK (status <> 'unpaid' OR supplier_id IS NOT NULL),
  UNIQUE (year, seq)
);
CREATE INDEX idx_fin_expenses_date     ON fin_expenses (expense_date, id);
CREATE INDEX idx_fin_expenses_category ON fin_expenses (category_id, expense_date);
-- A recurring template creates at most one expense per due date
CREATE UNIQUE INDEX idx_fin_expenses_recurring ON fin_expenses (recurring_id, expense_date) WHERE recurring_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Purchases (supplier invoices for stock) and supplier payments
-- ---------------------------------------------------------------------------
CREATE TABLE fin_purchases (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  -- P-2026-0001
  year               INTEGER NOT NULL,
  seq                INTEGER NOT NULL CHECK (seq >= 1),
  supplier_id        INTEGER NOT NULL REFERENCES fin_suppliers (id) ON DELETE RESTRICT,
  invoice_no         TEXT    CHECK (invoice_no IS NULL OR length(invoice_no) BETWEEN 1 AND 60),
  invoice_date       TEXT    NOT NULL CHECK (length(invoice_date) = 10),
  due_date           TEXT    CHECK (due_date IS NULL OR length(due_date) = 10),
  -- Goods value, plus freight/customs shared across the stock lines by value
  goods_cents        INTEGER NOT NULL CHECK (goods_cents >= 0),
  extra_costs_cents  INTEGER NOT NULL DEFAULT 0 CHECK (extra_costs_cents >= 0),
  tax_cents          INTEGER NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents        INTEGER NOT NULL CHECK (total_cents > 0),
  paid_cents         INTEGER NOT NULL DEFAULT 0 CHECK (paid_cents >= 0),
  status             TEXT    NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'voided')),
  attachment_key     TEXT    CHECK (attachment_key IS NULL OR length(attachment_key) <= 200),
  notes              TEXT    CHECK (notes IS NULL OR length(notes) <= 1000),
  void_reason        TEXT    CHECK (void_reason IS NULL OR length(void_reason) <= 200),
  idempotency_key    TEXT    NOT NULL UNIQUE,
  created_by         TEXT    NOT NULL,
  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (total_cents = goods_cents + extra_costs_cents + tax_cents),
  UNIQUE (year, seq)
);
-- The same supplier invoice can't be entered twice
CREATE UNIQUE INDEX idx_fin_purchases_invoice ON fin_purchases (supplier_id, invoice_no)
  WHERE invoice_no IS NOT NULL AND status = 'posted';
CREATE INDEX idx_fin_purchases_date ON fin_purchases (invoice_date, id);

CREATE TABLE fin_purchase_lines (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id       INTEGER NOT NULL REFERENCES fin_purchases (id) ON DELETE CASCADE,
  line_no           INTEGER NOT NULL CHECK (line_no >= 1),
  -- A stock line has a product; a non-stock line (e.g. shelving) names an account instead
  product_id        INTEGER REFERENCES products (id) ON DELETE RESTRICT,
  account_id        INTEGER REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  description       TEXT    NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 160),
  qty               INTEGER NOT NULL CHECK (qty >= 1),
  unit_cost_cents   INTEGER NOT NULL CHECK (unit_cost_cents >= 0),
  -- qty * unit cost + its share of extra costs: the value that enters stock
  landed_cents      INTEGER NOT NULL CHECK (landed_cents >= 0),
  CHECK ((product_id IS NULL) <> (account_id IS NULL)),
  UNIQUE (purchase_id, line_no)
);
CREATE INDEX idx_fin_purchase_lines_product ON fin_purchase_lines (product_id) WHERE product_id IS NOT NULL;

CREATE TABLE fin_supplier_payments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id      INTEGER NOT NULL REFERENCES fin_suppliers (id) ON DELETE RESTRICT,
  purchase_id      INTEGER REFERENCES fin_purchases (id) ON DELETE RESTRICT,
  expense_id       INTEGER REFERENCES fin_expenses (id) ON DELETE RESTRICT,
  paid_on          TEXT    NOT NULL CHECK (length(paid_on) = 10),
  amount_cents     INTEGER NOT NULL CHECK (amount_cents > 0),
  method_id        INTEGER NOT NULL REFERENCES fin_payment_methods (id) ON DELETE RESTRICT,
  account_id       INTEGER NOT NULL REFERENCES fin_accounts (id) ON DELETE RESTRICT,
  reference        TEXT    CHECK (reference IS NULL OR length(reference) <= 80),
  notes            TEXT    CHECK (notes IS NULL OR length(notes) <= 300),
  status           TEXT    NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'voided')),
  void_reason      TEXT    CHECK (void_reason IS NULL OR length(void_reason) <= 200),
  idempotency_key  TEXT    NOT NULL UNIQUE,
  created_by       TEXT    NOT NULL,
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  CHECK (purchase_id IS NULL OR expense_id IS NULL)
);
CREATE INDEX idx_fin_spay_supplier ON fin_supplier_payments (supplier_id, paid_on);
CREATE INDEX idx_fin_spay_purchase ON fin_supplier_payments (purchase_id) WHERE purchase_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Audit log: every finance change, who made it, and the before/after values
-- ---------------------------------------------------------------------------
CREATE TABLE fin_audit_log (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  username     TEXT    NOT NULL,
  ip           TEXT,
  action       TEXT    NOT NULL CHECK (length(action) BETWEEN 1 AND 40),
  entity       TEXT    NOT NULL CHECK (length(entity) BETWEEN 1 AND 40),
  entity_id    INTEGER,
  before_json  TEXT    CHECK (before_json IS NULL OR json_valid(before_json)),
  after_json   TEXT    CHECK (after_json IS NULL OR json_valid(after_json)),
  reason       TEXT    CHECK (reason IS NULL OR length(reason) <= 200)
);
CREATE INDEX idx_fin_audit_entity ON fin_audit_log (entity, entity_id, id);
CREATE INDEX idx_fin_audit_time   ON fin_audit_log (at);

-- ---------------------------------------------------------------------------
-- Settings (INSERT OR IGNORE: never overwrites values already changed)
-- ---------------------------------------------------------------------------
INSERT OR IGNORE INTO settings (key, value) VALUES
  -- First day of the books (YYYY-MM-DD); empty until opening balances are entered
  ('fin_books_start', ''),
  -- Nothing can be posted on or before this date (month-end lock); empty = no lock
  ('fin_locked_through', ''),
  -- When a sale becomes revenue: 'delivered' (recommended)
  ('fin_revenue_recognition', 'delivered'),
  ('fin_allow_negative_stock', '0'),
  -- VAT: off until the business is registered
  ('vat_registered', '0'),
  ('vat_number', ''),
  ('vat_start_date', ''),
  -- Basis points: 1500 = 15%
  ('vat_rate_bp', '1500'),
  -- 'inclusive': shop prices include VAT; 'exclusive': VAT is added on top
  ('vat_price_mode', 'inclusive'),
  -- Compulsory registration threshold, 12-month taxable turnover, in cents (Rs 3,000,000 from 1 Oct 2025)
  ('vat_threshold_cents', '300000000');
