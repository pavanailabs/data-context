// reviewMigration tests, with the Jira/Confluence layer replaced by an in-memory fake.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { DEMO_ISSUES, renderMigrations } = require('../src/schema/sample');

const keys = Object.fromEntries(DEMO_ISSUES.map((d, i) => [d.ref, `KAN-${i + 1}`]));
const issues = DEMO_ISSUES.map((d, i) => ({
  key: `KAN-${i + 1}`, summary: d.summary, type: d.type === 'bug' ? 'Bug' : 'Story',
  status: d.done ? 'Done' : 'To Do', isOpen: !d.done, isIncident: d.labels.includes('incident'),
  assignee: { accountId: 'a1', name: 'Priya' }, reporter: { accountId: 'a1', name: 'Priya' },
  labels: d.labels, url: `https://example.test/browse/KAN-${i + 1}`, text: `${d.summary}\n${d.body}`,
}));
let jiraCalls = 0;
const fakeAtlassian = {
  searchIssues: async (jql) => {
    jiraCalls++;
    if (jql.startsWith('key in')) {
      const wanted = jql.match(/[A-Z]+-\d+/g);
      return { issues: issues.filter((i) => wanted.includes(i.key)), viaApp: false };
    }
    return { issues, viaApp: false };
  },
  searchPages: async () => [],
};
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === './atlassian' ? fakeAtlassian : realLoad.call(this, request, ...rest);
};
const { parseSql } = require('../src/schema/parser');
const { reviewMigration } = require('../src/analysis');

const cat = parseSql(renderMigrations(keys));
const K = keys['inflight-amount']; // KAN-5: Migrate payments.amount_cents from integer to bigint

const NAIVE = `-- file: 006_payments_amount_bigint.sql
-- ${K} large B2B invoices overflow 32-bit integers
ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;`;

const FIXED = `-- file: 006_payments_amount_bigint.sql
-- ${K} daily_revenue reads amount_cents, and Postgres refuses ALTER TYPE while it exists
DROP MATERIALIZED VIEW daily_revenue;

-- ${K} large B2B invoices overflow 32-bit integers
ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;

-- ${K} recreate the revenue view (CREATE populates it)
CREATE MATERIALIZED VIEW daily_revenue AS
  SELECT date_trunc('day', o.created_at) AS day,
         sum(p.amount_cents) AS revenue_cents
  FROM orders o
  JOIN payments p ON p.order_id = o.id
  WHERE p.status = 'captured'
  GROUP BY 1;`;

const findings = (r) => r.statements.flatMap((s) => s.findings);
const codes = (r, severity) => findings(r).filter((f) => !severity || f.severity === severity).map((f) => f.code);

test('the naive 006 fails on Postgres because daily_revenue reads the column', async () => {
  const r = await reviewMigration(cat, NAIVE);
  assert.equal(r.verdict.blocking, true);
  assert.equal(r.verdict.errors, 1);
  assert.match(r.verdict.headline, /^Will fail as written: Postgres refuses to change payments\.amount_cents while daily_revenue reads it\. Impact if fixed: MEDIUM\.$/);
  assert.equal(r.verdict.level, 'MEDIUM');
  const err = findings(r).find((f) => f.severity === 'error');
  assert.equal(err.code, 'alter-type-view');
  assert.match(err.text, /cannot alter type of a column used by a view or rule/);
  assert.match(err.fix, /Drop daily_revenue .* recreate it .* same transaction/);
  assert.ok(codes(r, 'warn').includes('table-rewrite'), 'integer to bigint rewrites the table');
  assert.deepEqual(r.implements.map((i) => i.key), [K]);
  assert.equal(r.implements[0].summary, 'Migrate payments.amount_cents from integer to bigint');
  assert.deepEqual(r.conflicts, [], 'the work item named in the SQL is not a conflict');
  assert.ok(r.incidents.some((i) => i.key === keys['incident-refunds'] && i.asset === 'payments.amount_cents'));
  const s = r.statements[0];
  assert.deepEqual([s.kind, s.asset, s.change], ['type', 'payments.amount_cents', 'Change type of payments.amount_cents to BIGINT']);
  assert.equal(s.risk.level, 'MEDIUM');
  assert.ok(codes(r, 'warn').includes('also-affected'), 'refunds.amount_cents keeps INTEGER');
  assert.equal(r.dialect, 'postgres');
  assert.ok(r.notify.includes('Data & Analytics team'));
});

test('the fixed 006 has no errors, keeps daily_revenue\'s owner and says the view is recreated', async () => {
  const r = await reviewMigration(cat, FIXED);
  assert.equal(r.verdict.errors, 0);
  assert.equal(r.verdict.blocking, false);
  assert.match(r.verdict.headline, /^Runs as written, with \d+ warnings?\. Impact: (MEDIUM|HIGH|LOW)\.$/);
  const info = findings(r).find((f) => f.code === 'view-recreated');
  assert.ok(info && info.severity === 'info');
  assert.match(info.text, /unavailable in between/);
  assert.match(info.text, /no REFRESH is needed/);
  assert.doesNotMatch(info.text, /irreversible/i);
  assert.ok(!codes(r).includes('irreversible-drop'), 'dropping a view that is recreated is not data loss');
  const after = parseSql(FIXED, cat);
  assert.equal(after.views.daily_revenue.owner, 'Data & Analytics team');
  assert.deepEqual(r.implements.map((i) => i.key), [K]);
  assert.deepEqual(r.conflicts, []);
});

test('ADD COLUMN NOT NULL without a default is an error on a table that already existed', async () => {
  const r = await reviewMigration(cat, `-- ${K} x\nALTER TABLE refunds ADD COLUMN note TEXT NOT NULL;`);
  assert.equal(r.verdict.blocking, true);
  const f = findings(r).find((x) => x.code === 'add-not-null-no-default');
  assert.match(f.text, /column "note" of relation "refunds" contains null values/);
  assert.ok(f.fix);
  assert.match(r.verdict.headline, /^Will fail as written: Postgres refuses to add refunds\.note as NOT NULL without a default\./);
  // With a default, or on a table created in the same migration, it is fine.
  const ok = await reviewMigration(cat, `-- ${K} x\nALTER TABLE refunds ADD COLUMN note TEXT NOT NULL DEFAULT 'n/a';`);
  assert.equal(ok.verdict.errors, 0);
  const fresh = await reviewMigration(cat, `-- ${K} x\n-- owner: T\nCREATE TABLE audit (id int primary key);\nALTER TABLE audit ADD COLUMN note TEXT NOT NULL;`);
  assert.equal(fresh.verdict.errors, 0);
});

test('CREATE INDEX without CONCURRENTLY warns on an existing table, not on one created in the same migration', async () => {
  const existing = await reviewMigration(cat, `-- ${K} x\nCREATE INDEX idx_pay_provider ON payments (provider);`);
  const w = findings(existing).find((f) => f.code === 'index-blocks-writes');
  assert.equal(w.severity, 'warn');
  assert.match(w.text, /SHARE lock/);
  assert.match(w.fix, /CONCURRENTLY/);
  const fresh = await reviewMigration(cat, `-- ${K} x\n-- owner: T\nCREATE TABLE audit (id int primary key, who text);\nCREATE INDEX idx_audit_who ON audit (who);`);
  assert.ok(!codes(fresh).includes('index-blocks-writes'));
  assert.equal(fresh.verdict.warnings, 0);
});

test('CREATE INDEX CONCURRENTLY inside BEGIN … COMMIT is an error; outside it is fine', async () => {
  const inTxn = await reviewMigration(cat, `-- ${K} x\nBEGIN;\nCREATE INDEX CONCURRENTLY idx_pay_provider ON payments (provider);\nCOMMIT;`);
  const f = findings(inTxn).find((x) => x.code === 'concurrently-in-transaction');
  assert.equal(f.severity, 'error');
  assert.match(f.text, /cannot run inside a transaction block/);
  const plain = await reviewMigration(cat, `-- ${K} x\nCREATE INDEX CONCURRENTLY idx_pay_provider ON payments (provider);`);
  assert.equal(plain.verdict.errors, 0);
  assert.equal(plain.verdict.warnings, 0);
});

test('comments above BEGIN reach the statement: the key is found even when it sits above BEGIN', async () => {
  const r = await reviewMigration(cat, `-- ${K} widen\nBEGIN;\nALTER TABLE payments ADD COLUMN memo text;\nCOMMIT;`);
  assert.deepEqual(r.issueKeys, [K]);
  assert.ok(!codes(r).includes('no-issue-key'));
});

test('ADD FOREIGN KEY without NOT VALID warns on an existing table; NOT VALID and new tables do not', async () => {
  const sql = (tail) => `-- ${K} x\nALTER TABLE refunds ADD CONSTRAINT fk_ref_order FOREIGN KEY (payment_id) REFERENCES orders (id)${tail};`;
  const plain = await reviewMigration(cat, sql(''));
  const f = findings(plain).find((x) => x.code === 'fk-validates-table');
  assert.equal(f.severity, 'warn');
  assert.match(f.text, /SHARE ROW EXCLUSIVE/);
  assert.match(f.fix, /NOT VALID in its own short transaction/);
  const nv = await reviewMigration(cat, sql(' NOT VALID'));
  assert.ok(!codes(nv).includes('fk-validates-table'));
  const fresh = await reviewMigration(cat, `-- ${K} x\n-- owner: T\nCREATE TABLE shipments (id int primary key, order_id bigint);\nALTER TABLE shipments ADD FOREIGN KEY (order_id) REFERENCES orders (id);`);
  assert.ok(!codes(fresh).includes('fk-validates-table'));
});

test('DROP TABLE orders fails on Postgres: foreign keys and a view depend on it', async () => {
  const r = await reviewMigration(cat, `-- ${K} x\nDROP TABLE orders;`);
  assert.equal(r.verdict.blocking, true);
  const f = findings(r).find((x) => x.code === 'drop-has-dependents');
  assert.equal(f.severity, 'error');
  assert.match(f.text, /order_items\(order_id\)/);
  assert.match(f.text, /payments\(order_id\)/);
  assert.match(f.text, /daily_revenue/);
  assert.match(r.verdict.headline, /^Will fail as written: Postgres refuses to drop table orders/);
  assert.ok(codes(r, 'warn').includes('irreversible-drop'));
  assert.equal(r.verdict.level, 'HIGH');
});

test('DROP … CASCADE succeeds but is called out; DROP COLUMN with no dependents is just irreversible', async () => {
  const c = await reviewMigration(cat, `-- ${K} x\nDROP TABLE orders CASCADE;`);
  assert.equal(c.verdict.errors, 0);
  const w = findings(c).find((x) => x.code === 'cascade-drops');
  assert.match(w.text, /CASCADE also drops .*daily_revenue.*\(Postgres only mentions it in a NOTICE\)/);
  const d = await reviewMigration(cat, `-- ${K} x\nALTER TABLE customers DROP COLUMN full_name;`);
  assert.equal(d.verdict.errors, 0);
  assert.ok(codes(d, 'warn').includes('irreversible-drop'));
  assert.equal(d.statements[0].risk.level, 'MEDIUM');
  const multi = await reviewMigration(cat, `-- ${K} x\nDROP TABLE order_items, refunds;`);
  assert.equal(multi.verdict.errors, 0, 'tables dropped together do not block each other');
});

test('a drop that also drops its readers earlier in the same migration does not fail', async () => {
  const r = await reviewMigration(cat, `-- ${K} x\nDROP MATERIALIZED VIEW daily_revenue;\nALTER TABLE payments DROP COLUMN amount_cents;`);
  assert.equal(r.verdict.errors, 0, 'the view is already gone when the column is dropped');
});

test('SET NOT NULL warns about the scan; a validated CHECK first removes the warning', async () => {
  const plain = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ALTER COLUMN captured_at SET NOT NULL;`);
  const w = findings(plain).find((f) => f.code === 'set-not-null-scan');
  assert.equal(w.severity, 'warn');
  assert.match(w.fix, /NOT VALID.*VALIDATE CONSTRAINT.*SET NOT NULL/);
  const notYet = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ADD CONSTRAINT c CHECK (captured_at IS NOT NULL) NOT VALID;\nALTER TABLE payments ALTER COLUMN captured_at SET NOT NULL;`);
  assert.ok(codes(notYet).includes('set-not-null-scan'), 'a NOT VALID check does not skip the scan');
  const validated = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ADD CONSTRAINT c CHECK (captured_at IS NOT NULL) NOT VALID;\nALTER TABLE payments VALIDATE CONSTRAINT c;\nALTER TABLE payments ALTER COLUMN captured_at SET NOT NULL;`);
  assert.ok(!codes(validated).includes('set-not-null-scan'));
  assert.ok(codes(validated).includes('set-not-null-no-scan'));
});

test('a volatile default rewrites the table; a constant or now() does not', async () => {
  const bad = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ADD COLUMN ref uuid DEFAULT gen_random_uuid();`);
  assert.ok(codes(bad, 'warn').includes('volatile-default-rewrite'));
  for (const d of ["'x'", '0', 'now()', 'CURRENT_TIMESTAMP']) {
    const ok = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ADD COLUMN c timestamptz DEFAULT ${d};`);
    assert.ok(!codes(ok).includes('volatile-default-rewrite'), d);
  }
});

test('a rename on Postgres says what follows and what breaks', async () => {
  const r = await reviewMigration(cat, `-- ${K} x\nALTER TABLE orders RENAME TO purchase_orders;`);
  assert.equal(r.verdict.errors, 0);
  const f = findings(r).find((x) => x.code === 'rename-breaks-callers');
  assert.match(f.text, /Postgres updates views and foreign keys/);
  assert.match(f.text, /every query, ORM model, report, job or function that uses the old name breaks/);
  assert.equal(r.statements[0].risk.level, 'HIGH');
  assert.equal(r.statements[0].kind, 'rename');
});

test('MySQL: a rename breaks the views that read the table; MODIFY with a type change copies the table', async () => {
  const my = parseSql(`
    CREATE TABLE \`orders\` (\`id\` bigint NOT NULL AUTO_INCREMENT, \`total\` int NOT NULL, PRIMARY KEY (\`id\`)) ENGINE=InnoDB;
    CREATE VIEW \`order_totals\` AS SELECT id, total FROM \`orders\`;`);
  assert.equal(my.dialect, 'mysql');
  const rename = await reviewMigration(my, `-- ${K} x\nRENAME TABLE orders TO purchase_orders;`);
  assert.equal(rename.dialect, 'mysql');
  const f = findings(rename).find((x) => x.code === 'rename-breaks-callers');
  assert.match(f.text, /breaks every query, ORM model, report or job/);
  assert.match(f.text, /order_totals/);
  assert.match(f.text, /MySQL does not update view definitions/);
  assert.doesNotMatch(f.text, /Postgres/);
  const modify = await reviewMigration(my, `-- ${K} x\nALTER TABLE orders MODIFY COLUMN total BIGINT NOT NULL;`);
  const m = findings(modify).find((x) => x.code === 'mysql-table-copy');
  assert.equal(m.severity, 'warn');
  assert.match(m.text, /ALGORITHM=COPY/);
  assert.equal(modify.verdict.errors, 0, 'MySQL does not refuse a type change under a view');
  assert.doesNotMatch(JSON.stringify(modify), /cannot alter type of a column used by a view/);
});

test('other open work on a touched asset is a conflict; the work item named in the SQL is not', async () => {
  const withKey = await reviewMigration(cat, `-- ${keys['inflight-name']} drop it\nALTER TABLE customers DROP COLUMN full_name;`);
  assert.deepEqual(withKey.conflicts, []);
  assert.deepEqual(withKey.implements.map((i) => i.key), [keys['inflight-name']]);
  const other = await reviewMigration(cat, `-- ${K} unrelated\nALTER TABLE customers DROP COLUMN full_name;`);
  assert.deepEqual(other.conflicts.map((c) => c.key), [keys['inflight-name']]);
  assert.equal(other.conflicts[0].asset, 'customers.full_name');
  assert.equal(other.conflicts[0].assignee, 'Priya');
  assert.ok(codes(other, 'warn').includes('open-work-conflict'));
  // opts.issueKey counts as "named" too.
  const viaOpt = await reviewMigration(cat, 'ALTER TABLE customers DROP COLUMN full_name;', { issueKey: keys['inflight-name'].toLowerCase() });
  assert.deepEqual(viaOpt.conflicts, []);
  assert.deepEqual(viaOpt.issueKeys, [keys['inflight-name']]);
  assert.ok(!codes(viaOpt).includes('no-issue-key'));
});

test('a new table without an owner warns; a key-less migration gets one warning, not one per statement', async () => {
  const r = await reviewMigration(cat, 'CREATE TABLE a (id int primary key);\nCREATE TABLE b (id int primary key);');
  assert.equal(codes(r).filter((c) => c === 'no-issue-key').length, 1);
  assert.equal(codes(r).filter((c) => c === 'new-table-no-owner').length, 2);
  const owned = await reviewMigration(cat, `-- ${K} x\n-- owner: Team A\nCREATE TABLE a (id int primary key);\nCOMMENT ON TABLE a IS 'owner: Team B';`);
  assert.ok(!codes(owned).includes('new-table-no-owner'));
});

test('statements that are not understood become info findings, and the review never throws', async () => {
  const r = await reviewMigration(cat, `-- ${K} x\nGRANT SELECT ON payments TO analyst;\nSELEC garbage ((( ;\nALTER TABLE payments ALTER COLUMN provider TYPE varchar(40);`);
  const info = findings(r).filter((f) => f.code === 'not-understood');
  assert.equal(info.length, 2);
  assert.match(info[0].text, /^Not understood, not reviewed: GRANT/);
  assert.equal(r.parsed.statements, 3);
  assert.equal(r.parsed.understood, 1);
  for (const junk of ['', '   ', ';;;', 'not sql at all', "'unterminated", '/* open comment', null, undefined, 42, '\u0000\ufffd']) {
    const g = await reviewMigration(cat, junk);
    assert.ok(g.verdict && typeof g.verdict.headline === 'string', String(junk));
    assert.equal(g.verdict.blocking, false);
  }
  const nothing = await reviewMigration(cat, 'garbage garbage');
  assert.match(nothing.verdict.headline, /^Nothing to review/);
});

test('a null catalog works: lint only, no impact, still never throws', async () => {
  const r = await reviewMigration(null, `-- ${K} x\nBEGIN;\nCREATE INDEX CONCURRENTLY i ON t (a);\nCOMMIT;\nALTER TABLE t ADD COLUMN c int NOT NULL;`);
  assert.deepEqual(codes(r, 'error').sort(), ['add-not-null-no-default', 'concurrently-in-transaction']);
  assert.equal(r.verdict.level, 'LOW');
  assert.deepEqual(r.conflicts, []);
  const none = await reviewMigration(undefined, 'CREATE TABLE a (id int);', { issueKey: 'X-1' });
  assert.equal(none.issueKeys[0], 'X-1');
});

test('the headline leads with whether it runs, then the impact', async () => {
  const clean = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ALTER COLUMN provider TYPE varchar(64);`);
  assert.match(clean.verdict.headline, /^Runs as written, with 1 warning\. Impact: LOW\.$/, clean.verdict.headline);
  const none = await reviewMigration(cat, `-- ${K} x\nALTER TABLE payments ALTER COLUMN provider SET DEFAULT 'card';`);
  assert.equal(none.verdict.headline, 'No issues found. Impact: LOW.');
  assert.equal(none.verdict.blocking, false);
  const two = await reviewMigration(cat, `-- ${K} x\nDROP TABLE orders;\nALTER TABLE refunds ADD COLUMN n TEXT NOT NULL;`);
  assert.match(two.verdict.headline, /\(and 1 more error\)/);
});

test('findings are one or two plain sentences; fixes are one sentence or a snippet', async () => {
  const r = await reviewMigration(cat, NAIVE);
  for (const f of findings(r)) {
    assert.ok(f.text.length < 420, f.code);
    assert.ok(!f.fix || f.fix.length < 420, f.code);
    assert.ok(['error', 'warn', 'info'].includes(f.severity));
  }
});

test('a review shares Jira lookups through workCache and through its own cache', async () => {
  jiraCalls = 0;
  const workCache = new Map();
  await reviewMigration(cat, NAIVE, { workCache });
  const first = jiraCalls;
  await reviewMigration(cat, NAIVE, { workCache });
  assert.equal(jiraCalls, first, 'the second review made no new searches');
});
