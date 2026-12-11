// In-memory SQLite stand-in for D1 (same engine). Applies the base schema
// (live tables after 0001-0008) and the finance migration, with foreign keys on.
// batch() runs in one transaction and rolls back on any error, like D1.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path) => readFileSync(root + path, 'utf8');

export function makeDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(read('tests/finance/fixtures/base-schema.sql'));
  sqlite.exec(read('database/migrations/0009_finance_core.sql'));
  const check = (params) => {
    if (params.some((p) => p === undefined)) throw new Error('undefined bind value');
    return params;
  };
  return {
    sqlite,
    all: async (sql, params = []) => sqlite.prepare(sql).all(...check(params)),
    batch: async (statements) => {
      sqlite.exec('BEGIN');
      try {
        for (const s of statements) sqlite.prepare(s.sql).run(...check(s.params));
        sqlite.exec('COMMIT');
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    run: (sql, ...params) => sqlite.prepare(sql).run(...params),
    get: (sql, ...params) => sqlite.prepare(sql).get(...params),
  };
}

export const owner = { username: 'owner', ip: '127.0.0.1' };

// Three catalogue products like the live shop's (prices in cents)
export function seedProducts(db) {
  db.run("INSERT INTO categories (name, slug) VALUES ('Kitchen Appliances', 'kitchen-appliances')");
  db.run("INSERT INTO products (category_id, name, slug, price_cents) VALUES (1, 'Air Fryer 6.6L BXY-1718', 'air-fryer', 189500)");
  db.run("INSERT INTO products (category_id, name, slug, price_cents) VALUES (1, 'Electric Rice Cooker 1.8L ST-9346', 'rice-cooker', 169500)");
  db.run("INSERT INTO products (category_id, name, slug, price_cents) VALUES (1, 'Hair Dryer 2000W ST-5706', 'hair-dryer', 134500)");
  return { fryer: 1, cooker: 2, dryer: 3 };
}

export const accountId = (db, code) => db.get('SELECT id FROM fin_accounts WHERE code = ?', code).id;
export const methodId = (db, name) => db.get('SELECT id FROM fin_payment_methods WHERE name = ?', name).id;
export const categoryId = (db, name) => db.get('SELECT id FROM fin_expense_categories WHERE name = ?', name).id;
