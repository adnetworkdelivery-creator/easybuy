# Easy Buy finance module

The accounting and financial management system for Easy Buy, built in stages.
The live shop's code lives on the owner's computer; this repository holds the
finance module until it's merged into that code (from Stage 3 on).

## Stage 2 (this branch): database and accounting design

| Path | What it is |
|---|---|
| `database/migrations/0009_finance_core.sql` | New tables: chart of accounts, journal, customers, suppliers, payment methods, sales, payments, returns, expenses, purchases, stock movements, audit log, finance and VAT settings. Adds stock and cost columns to `products`. Nothing existing is changed or removed. |
| `backend/src/finance/money.js` | Integer-cents maths, VAT split, exact allocation |
| `backend/src/finance/calc.js` | Sale totals, landed cost, moving weighted average stock cost |
| `backend/src/finance/ledger.js` | Double-entry engine: validation, journal SQL, database guards, reversals |
| `backend/src/finance/postings.js` | Posting rules (which accounts each event debits and credits) |
| `backend/src/finance/service.js` | Operations: opening balances, sales, delivery, payments, refunds, returns, cancellations, expenses, voids, purchases, supplier payments, stock adjustments, owner money |
| `backend/src/finance/reports.js` | Trial balance, profit and loss, balance sheet, balances, integrity check |
| `tests/finance/` | 31 tests, including a full worked fortnight of trading checked against hand calculations |

Run the tests (Node 22.13+): `npm test`
