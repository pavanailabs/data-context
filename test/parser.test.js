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
