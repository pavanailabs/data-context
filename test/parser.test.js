// Run with: npm test   (Node's built-in test runner, no extra dependencies)
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSql, splitStatements } = require('../src/schema/parser');
const { renderMigrations, DEMO_ISSUES } = require('../src/schema/sample');

test('splits statements without breaking on semicolons in strings, comments or $$ bodies', () => {
  const stmts = splitStatements(`
    -- PAY-1 first
    CREATE TABLE a (x text DEFAULT 'a;b');
    CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN RETURN NEW; END; $$ LANGUAGE plpgsql;
    /* block; comment */ CREATE TABLE b (y int);
  `);
  assert.equal(stmts.length, 3);
  assert.deepEqual(stmts[0].comments, ['PAY-1 first']);
  assert.match(stmts[1].sql, /^CREATE FUNCTION/);
});

test('parses the demo migrations completely', () => {
  const keys = Object.fromEntries(DEMO_ISSUES.map((d, i) => [d.ref, `DEMO-${i + 1}`]));
  const cat = parseSql(renderMigrations(keys));
  assert.equal(cat.stats.skipped, 0);
  assert.deepEqual(Object.keys(cat.tables).sort(), ['customers', 'order_items', 'orders', 'payments', 'refunds']);
  assert.deepEqual(cat.views.daily_revenue.dependsOn.sort(), ['orders', 'payments']);
  assert.equal(cat.tables.payments.owner, 'Payments team');
  const notNull = cat.history.find((h) => h.kind === 'alter_column' && h.column === 'customer_id');
  assert.equal(notNull.file, '005_guest_checkout_hotfix.sql');
  assert.deepEqual(notNull.issueKeys, ['DEMO-4']);
  assert.equal(cat.tables.orders.columns.find((c) => c.name === 'customer_id').nullable, false);
});

test('handles MySQL dumps: backticks, KEY/CONSTRAINT lines, double-quoted comments', () => {
  const cat = parseSql(`
    CREATE TABLE \`users\` (
      \`id\` int(11) unsigned NOT NULL AUTO_INCREMENT,
      \`email\` varchar(190) NOT NULL COMMENT "login; unique",
      \`team_id\` int(11) DEFAULT NULL,
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`users_email_unique\` (\`email\`),
      CONSTRAINT \`fk_team\` FOREIGN KEY (\`team_id\`) REFERENCES \`teams\` (\`id\`) ON DELETE SET NULL
    ) ENGINE=InnoDB COMMENT='app users';`);
  const u = cat.tables.users;
  assert.deepEqual(u.primaryKey, ['id']);
  assert.equal(u.columns.find((c) => c.name === 'email').comment, 'login; unique');
  assert.equal(u.comment, 'app users');
  assert.equal(u.foreignKeys[0].refTable, 'teams');
  assert.equal(u.foreignKeys[0].onDelete, 'SET NULL');
});

test('follows renames of columns and tables through foreign keys', () => {
  const cat = parseSql(`
    CREATE TABLE teams (id int primary key);
    CREATE TABLE users (id int primary key, team_id int references teams(id));
    -- ENG-42 rename for clarity
    ALTER TABLE users RENAME COLUMN team_id TO org_id;
    ALTER TABLE teams RENAME TO orgs;`);
  assert.equal(cat.tables.users.foreignKeys[0].columns[0], 'org_id');
  assert.equal(cat.tables.users.foreignKeys[0].refTable, 'orgs');
  assert.deepEqual(cat.tables.orgs.previousNames, ['teams']);
  assert.deepEqual(cat.history.find((h) => h.kind === 'rename_column').issueKeys, ['ENG-42']);
});

test('append mode applies new migrations on top of an existing catalog', () => {
  const base = parseSql('CREATE TABLE orders (id int primary key, total int);');
  const next = parseSql('-- file: 002.sql\nALTER TABLE orders ADD COLUMN discount_cents integer NOT NULL DEFAULT 0;', base);
  assert.equal(next.tables.orders.columns.length, 3);
  assert.equal(base.tables.orders.columns.length, 2, 'base catalog is not mutated');
  assert.equal(next.history[next.history.length - 1].file, '002.sql');
});

test('unknown statements are skipped, not fatal', () => {
  const cat = parseSql('GRANT SELECT ON orders TO reporting; CREATE TABLE ok (id int); CREATE POLICY p ON ok USING (true);');
  assert.ok(cat.tables.ok);
  assert.equal(cat.stats.skipped, 2);
});

/* ---------- v1.1: owners, carry-forward, dialect, stamps ---------- */

test('owner rules: CREATE sets, ALTER only fills a gap, COMMENT transfers', () => {
  const cat = parseSql(`
    -- owner: Payments team
    CREATE TABLE payments (id int primary key, amount int);
    -- owner: Someone else
    ALTER TABLE payments ADD COLUMN note text;
    CREATE TABLE loose (id int);
    -- owner: Filled in later
    ALTER TABLE loose ADD COLUMN x int;
    COMMENT ON TABLE payments IS 'owner: Finance team';`);
  assert.equal(cat.tables.loose.owner, 'Filled in later', 'ALTER fills a missing owner');
  assert.equal(cat.tables.payments.owner, 'Finance team', 'COMMENT ON TABLE transfers');
  const kept = parseSql('-- owner: Payments team\nCREATE TABLE p (id int);\n-- owner: Other\nALTER TABLE p ADD COLUMN y int;');
  assert.equal(kept.tables.p.owner, 'Payments team', 'ALTER never replaces an owner');
});

test('a dropped and re-created view or table keeps its owner unless the CREATE names one', () => {
  const base = parseSql('-- owner: Data team\nCREATE TABLE t (id int);\n-- owner: Data team\nCREATE VIEW v AS SELECT id FROM t;');
  const same = parseSql('DROP VIEW v; CREATE VIEW v AS SELECT id FROM t; DROP TABLE t; CREATE TABLE t (id int);', base);
  assert.equal(same.views.v.owner, 'Data team');
  assert.equal(same.tables.t.owner, 'Data team');
  const replaced = parseSql('CREATE OR REPLACE VIEW v AS SELECT id, 1 AS one FROM t;', base);
  assert.equal(replaced.views.v.owner, 'Data team');
  const moved = parseSql('DROP VIEW v;\n-- owner: BI team\nCREATE VIEW v AS SELECT id FROM t;', base);
  assert.equal(moved.views.v.owner, 'BI team', 'an annotated CREATE wins');
});

test('comments above BEGIN / SET / COMMIT carry forward to the next statement', () => {
  const cat = parseSql(`
    -- file: 006.sql
    -- PAY-9 widen the amount
    -- owner: Payments team
    BEGIN;
    SET lock_timeout = '5s';
    CREATE TABLE a (id int);
    COMMIT;`);
  assert.equal(cat.tables.a.owner, 'Payments team');
  const h = cat.history[0];
  assert.deepEqual(h.issueKeys, ['PAY-9']);
  assert.equal(h.file, '006.sql');
  assert.equal(cat.stats.skipped, 0, 'transaction control is understood');
});

test('REFRESH MATERIALIZED VIEW is understood and records nothing', () => {
  const cat = parseSql('CREATE TABLE t (id int); CREATE MATERIALIZED VIEW v AS SELECT id FROM t; REFRESH MATERIALIZED VIEW CONCURRENTLY v;');
  assert.equal(cat.stats.skipped, 0);
  assert.equal(cat.history.length, 2);
});

test('an index on a known view attaches to the view, not to a phantom table', () => {
  const cat = parseSql('CREATE TABLE t (id int, d date); CREATE MATERIALIZED VIEW v AS SELECT d FROM t; CREATE UNIQUE INDEX v_d ON v (d);');
  assert.deepEqual(Object.keys(cat.tables), ['t']);
  assert.deepEqual(cat.views.v.indexes, [{ name: 'v_d', columns: ['d'], unique: true }]);
});

test('dialect: MySQL signals switch it, otherwise the base dialect (default postgres) stays', () => {
  assert.equal(parseSql('CREATE TABLE t (id int);').dialect, 'postgres');
  assert.equal(parseSql('CREATE TABLE `t` (id int) ENGINE=InnoDB;').dialect, 'mysql');
  assert.equal(parseSql('ALTER TABLE t MODIFY COLUMN c bigint;').dialect, 'mysql');
  assert.equal(parseSql("COMMENT ON TABLE t IS 'uses `x` quoting';").dialect, 'postgres', 'backticks inside a string are not a signal');
  const base = parseSql('CREATE TABLE `t` (id int);');
  assert.equal(parseSql('CREATE TABLE u (id int);', base).dialect, 'mysql');
});

test('history entries carry stmt, at, op and the types; defaultIssueKeys fill gaps only', () => {
  const base = parseSql('CREATE TABLE p (id int primary key, amount integer, note text);');
  const next = parseSql(`
    -- KEEP-1 own key
    ALTER TABLE p ALTER COLUMN amount TYPE bigint;
    ALTER TABLE p ALTER COLUMN note SET NOT NULL;
    ALTER TABLE p ALTER COLUMN note DROP DEFAULT;`, base, { at: '2026-12-20T10:00:00.000Z', defaultIssueKeys: ['PLAT-1'] });
  const added = next.history.slice(base.history.length);
  assert.deepEqual(added.map((h) => h.stmt), [0, 1, 2]);
  assert.ok(added.every((h) => h.at === '2026-12-20T10:00:00.000Z'));
  assert.deepEqual([added[0].op, added[0].fromType, added[0].toType], ['type', 'integer', 'bigint']);
  assert.equal(added[1].op, 'set_not_null');
  assert.equal(added[2].op, 'drop_default');
  assert.deepEqual(added[0].issueKeys, ['KEEP-1']);
  assert.deepEqual(added[1].issueKeys, ['PLAT-1']);
  assert.equal(base.history[0].at, undefined, 'no `at` unless asked');
  assert.equal(base.history[0].stmt, 0);
});

test('onStatement sees every statement with the live catalog, before it is applied', () => {
  const seen = [];
  parseSql('CREATE TABLE a (id int); ALTER TABLE a ADD COLUMN b int;', null, {
    onStatement: (i) => seen.push([i.index, Object.keys(i.catalog.tables), i.catalog.tables.a?.columns.length]),
  });
  assert.deepEqual(seen, [[0, [], undefined], [1, ['a'], 1]]);
});

test('CASCADE removes dependent views and foreign keys; IF NOT EXISTS on an existing table does nothing', () => {
  const base = parseSql('CREATE TABLE a (id int primary key); CREATE TABLE b (a_id int references a(id)); CREATE VIEW v AS SELECT id FROM a;');
  const c = parseSql('DROP TABLE a CASCADE;', base);
  assert.deepEqual(Object.keys(c.views), []);
  assert.equal(c.tables.b.foreignKeys.length, 0);
  const again = parseSql('CREATE TABLE IF NOT EXISTS a (id int, extra text);', base);
  assert.equal(again.tables.a.columns.length, 1);
});

test('a view reads a column only when its SQL does: aliases are resolved', () => {
  const cat = parseSql('CREATE TABLE o (id int, created_at date); CREATE TABLE p (id int, order_id int, amount int); CREATE VIEW v AS SELECT x.created_at, sum(y.amount) FROM o x JOIN p y ON y.order_id = x.id GROUP BY 1;');
  const { viewReadsColumn } = require('../src/schema/parser');
  assert.equal(viewReadsColumn(cat, cat.views.v, 'p', 'amount'), true);
  assert.equal(viewReadsColumn(cat, cat.views.v, 'p', 'id'), false, 'only o.id is read');
  assert.equal(viewReadsColumn(cat, cat.views.v, 'o', 'id'), true);
});
