// Analysis tests with the Jira/Confluence layer replaced by an in-memory fake.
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
const fakeAtlassian = {
  // Over-fetch on purpose: the analysis must do the precise filtering itself.
  searchIssues: async (jql) => {
    if (jql.startsWith('key in')) {
      const wanted = jql.match(/KAN-\d+/g);
      return { issues: issues.filter((i) => wanted.includes(i.key)), viaApp: false };
    }
    return { issues, viaApp: false };
  },
  searchPages: async () => [
    { id: '1', title: 'How do I use my card with Apple Pay', excerpt: 'refunds are processed within 3 days', url: 'x', lastModified: '2026-01-01T00:00:00.000Z' },
    { id: '2', title: 'Payments data model', excerpt: 'payments.amount_cents is stored in minor units', url: 'y', lastModified: '2026-12-01T00:00:00.000Z' },
  ],
};
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === './atlassian' ? fakeAtlassian : realLoad.call(this, request, ...rest);
};
const { parseSql } = require('../src/schema/parser');
const A = require('../src/analysis');

const cat = parseSql(renderMigrations(keys));

test('type change on a column read by a materialized view, with an incident and open work', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'change type to bigint');
  assert.equal(r.risk.level, 'MEDIUM');
  assert.deepEqual(r.dependencies.views.map((v) => v.view), ['daily_revenue']);
  assert.deepEqual(r.incidents.map((i) => i.key), [keys['incident-refunds']]);
  assert.deepEqual(r.openWork.map((i) => i.key), [keys['inflight-amount']]);
  assert.ok(r.notify.includes('Data & Analytics team'));
  assert.deepEqual(r.docs.map((d) => d.id), ['2'], 'stemmed Confluence noise is filtered out');
});

test('the work item describing a change does not conflict with itself', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'bigint', { excludeKeys: [keys['inflight-amount']] });
  assert.equal(r.openWork.length, 0);
});

test('renaming a heavily referenced table is high risk', async () => {
  const r = await A.assessImpact(cat, 'orders', 'rename');
  assert.equal(r.risk.level, 'HIGH');
  assert.deepEqual(r.dependencies.referencedBy.map((d) => d.table).sort(), ['order_items', 'payments']);
});

test('explain links a column change to the incident that caused it', async () => {
  const r = await A.explainAsset(cat, 'orders.customer_id');
  const hotfix = r.whyItChanged.find((h) => h.migration === '005_guest_checkout_hotfix.sql');
  assert.equal(hotfix.workItems[0].key, keys.incident);
  assert.equal(r.owners.team, 'Commerce Platform team');
});

test('resolves bare, ambiguous and misspelled names helpfully', () => {
  assert.equal(A.resolveAsset(cat, 'customer_id').asset.id, 'orders.customer_id');
  assert.deepEqual(A.resolveAsset(cat, 'amount_cents').candidates, ['payments.amount_cents', 'refunds.amount_cents']);
  assert.ok(A.resolveAsset(cat, 'paymnts').error);
});

test('finds the assets a work item mentions, preferring table.column mentions', () => {
  const ids = (ref) => A.findAssetsInText(cat, issues.find((i) => i.key === keys[ref]).text).map((a) => a.id);
  assert.deepEqual(ids('inflight-name'), ['customers.full_name']);
  assert.ok(ids('inflight-amount').includes('payments.amount_cents'));
});

test('infers the kind of change from a summary', () => {
  assert.equal(A.normaliseChange('Migrate payments.amount_cents from integer to bigint'), 'type');
  assert.equal(A.normaliseChange('Drop legacy column customers.full_name'), 'drop');
  assert.equal(A.normaliseChange('Rename orders.total_cents'), 'rename');
});

test('plain-word table names need a schema signal, so business tickets do not count', () => {
  const orders = { kind: 'table', table: 'orders', id: 'orders' };
  assert.equal(A.mentions('Orders are getting duplicated for some customers', orders, cat), false);
  assert.equal(A.mentions('Campaign: email customers about their recent orders', orders, cat), false);
  assert.equal(A.mentions('Add an index on the orders table', orders, cat), true);
  assert.equal(A.mentions('Backfill orders where customer_id is missing', orders, cat), true);
  assert.equal(A.mentions('checkout failing because orders.customer_id was NULL', orders, cat), true);
  // Names with an underscore are distinctive on their own.
  assert.equal(A.mentions('The daily_revenue numbers look off', { kind: 'view', table: 'daily_revenue', id: 'daily_revenue' }, cat), true);
});

test('JQL for plain-word tables asks for a schema word or a distinctive column', () => {
  const jql = A.jqlFor({ kind: 'table', table: 'orders', id: 'orders' }, cat);
  assert.match(jql, /orders AND \(table OR/);
  assert.match(jql, /text ~ "customer_id"/);
});

/* ---------- v1.1 ---------- */

const own = [keys['inflight-amount']];
const sum = (r) => r.risk.breakdown.reduce((n, b) => n + b.points, 0);

test('calibration: bigint change with its own work item excluded is MEDIUM (view 3 + refunds incident 2)', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'change type to bigint', { excludeKeys: own });
  assert.equal(r.risk.level, 'MEDIUM');
  assert.equal(r.risk.score, 5);
  assert.deepEqual(r.risk.breakdown.map((b) => [b.factor, b.points]), [['Views', 3], ['Past incidents', 2]]);
  assert.equal(r.summary.level, 'MEDIUM');
  assert.deepEqual([r.summary.openWork, r.summary.incidents], [0, 1]);
  assert.ok(r.summary.notify >= 2);
});

test('calibration: renaming orders is HIGH, dropping customers.full_name is MEDIUM', async () => {
  const rename = await A.assessImpact(cat, 'orders', 'rename');
  assert.equal(rename.risk.level, 'HIGH');
  const drop = await A.assessImpact(cat, 'customers.full_name', 'drop', { excludeKeys: [keys['inflight-name']] });
  assert.equal(drop.risk.level, 'MEDIUM');
  assert.equal(drop.risk.score, 3, 'irreversibility alone is 3 points');
});

test('the breakdown always sums to the score and reasons are its details', async () => {
  for (const [asset, change] of [['payments.amount_cents', 'bigint'], ['orders', 'rename'], ['customers.full_name', 'drop'], ['orders.customer_id', 'not null'], ['daily_revenue', 'drop'], ['refunds', '']]) {
    const r = await A.assessImpact(cat, asset, change);
    assert.equal(sum(r), r.risk.score, `${asset} ${change}`);
    if (r.risk.breakdown.length) assert.deepEqual(r.risk.reasons, r.risk.breakdown.map((b) => b.detail));
  }
});

test('Postgres rename: views and foreign keys follow, so they are not scored as breaking', async () => {
  const r = await A.assessImpact(cat, 'orders', 'rename');
  assert.ok(!r.risk.breakdown.some((b) => b.factor === 'Foreign keys'));
  const views = r.risk.breakdown.find((b) => b.factor === 'Views');
  assert.equal(views.points, 0);
  assert.match(views.detail, /Postgres updates them/);
  assert.match(r.risk.reasons.join(' '), /every query, ORM model, report or job/i);
  assert.ok(r.recommendedSteps.some((s) => /expand\/contract/.test(s)));
  assert.ok(r.recommendedSteps.some((s) => /Constraint and index names also keep the old name/.test(s)));
});

test('MySQL rename: views that read the table break and are scored', async () => {
  const my = { ...cat, dialect: 'mysql' };
  const r = await A.assessImpact(my, 'orders', 'rename');
  const views = r.risk.breakdown.find((b) => b.factor === 'Views');
  assert.equal(views.points, 3);
  assert.match(views.detail, /MySQL does not update view definitions/);
  assert.ok(r.recommendedSteps.some((s) => /Redefine daily_revenue/.test(s)));
  assert.ok(!r.recommendedSteps.some((s) => /Postgres/.test(s)));
});

test('type change on a column a view reads: drop/recreate step, exact Postgres error, never "refresh after deploying"', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'change type to bigint', { excludeKeys: own });
  const all = [...r.risk.reasons, ...r.recommendedSteps].join('\n');
  assert.match(all, /cannot alter type of a column used by a view or rule/);
  const step = r.recommendedSteps.find((s) => /^Drop daily_revenue/.test(s));
  assert.match(step, /recreate it, all in one transaction/);
  assert.match(step, /indexes, grants and comments/);
  assert.match(step, /takes as long as its query/);
  assert.doesNotMatch(all, /refresh of|after deploying/i);
  assert.ok(r.recommendedSteps.some((s) => /rewrites the table .* ACCESS EXCLUSIVE/.test(s)), 'integer to bigint rewrites');
});

test('a varchar widening needs no rewrite, and every ALTER TYPE still locks', async () => {
  assert.equal(A.typeChangeRewrites('integer', 'bigint'), true);
  assert.equal(A.typeChangeRewrites('char(3)', 'varchar(10)'), true);
  assert.equal(A.typeChangeRewrites('varchar(32)', 'varchar(64)'), false);
  assert.equal(A.typeChangeRewrites('varchar(64)', 'text'), false);
  assert.equal(A.typeChangeRewrites('varchar(20)', 'varchar(10)'), true);
  const r = await A.assessImpact(cat, 'orders.status', 'change type to text');
  assert.ok(r.recommendedSteps.some((s) => /needs no table rewrite, but it still takes an ACCESS EXCLUSIVE lock/.test(s)));
});

test('dropping something a view reads: Postgres needs CASCADE, which drops the view silently', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'drop');
  assert.match(r.risk.reasons.join(' '), /CASCADE.*NOTICE/);
  assert.ok(r.recommendedSteps.some((s) => /Do not rely on CASCADE/.test(s)));
  assert.ok(r.risk.score >= 6);
});

test('alsoAffected lists refunds.amount_cents when payments.amount_cents becomes BIGINT', async () => {
  const r = await A.assessImpact(cat, 'payments.amount_cents', 'change type to bigint', { excludeKeys: own });
  const item = r.alsoAffected.find((a) => a.object === 'refunds.amount_cents');
  assert.ok(item, JSON.stringify(r.alsoAffected));
  assert.match(item.how, /INTEGER/);
  assert.match(item.how, /2,147,483,647/);
  assert.equal(item.owner, 'Payments team');
  assert.ok(r.notify.includes('Payments team'));
});

test('alsoAffected: foreign key columns follow a key type change; views reading affected views', async () => {
  const orders = await A.assessImpact(cat, 'orders.id', 'change type to integer');
  assert.deepEqual(orders.alsoAffected.filter((a) => a.kind === 'fk-column').map((a) => a.object).sort(), ['order_items.order_id', 'payments.order_id']);
  const chained = parseSql(`${renderMigrations(keys)}\nCREATE VIEW rev_report AS SELECT day FROM daily_revenue;`);
  const r = await A.assessImpact(chained, 'payments.amount_cents', 'change type to bigint');
  assert.ok(r.alsoAffected.some((a) => a.object === 'rev_report' && a.kind === 'view'));
});

test('docs are flagged stale only against appended (timestamped) history', async () => {
  const plain = await A.assessImpact(cat, 'payments.amount_cents', 'bigint');
  assert.ok(plain.docs.length && plain.docs.every((d) => d.stale === undefined), 'no `at`, no flag');
  const appended = parseSql('-- file: 006_payments_amount_bigint.sql\n-- KAN-5 widen\nALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;', cat, { at: '2026-12-20T12:00:00.000Z' });
  const r = await A.assessImpact(appended, 'payments.amount_cents', 'bigint');
  const page = r.docs.find((d) => d.id === '2');
  assert.equal(page.stale, true);
  assert.equal(page.staleReason, 'Last edited before 006_payments_amount_bigint.sql changed payments.amount_cents (20 Dec 2026)');
  const e = await A.explainAsset(appended, 'payments.amount_cents');
  assert.equal(e.docs.find((d) => d.id === '2').stale, true);
  const older = parseSql('ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;', cat, { at: '2026-06-01T00:00:00.000Z' });
  assert.equal((await A.assessImpact(older, 'payments.amount_cents', 'x')).docs.find((d) => d.id === '2').stale, undefined, 'page was edited after the change');
});

test('workCache shares Jira lookups between calls', async () => {
  let searches = 0;
  const real = fakeAtlassian.searchIssues;
  fakeAtlassian.searchIssues = async (...a) => { searches++; return real(...a); };
  try {
    const workCache = new Map();
    await A.assessImpact(cat, 'payments.amount_cents', 'bigint', { workCache });
    const first = searches;
    await A.assessImpact(cat, 'payments.amount_cents', 'drop', { workCache });
    assert.equal(searches, first, 'second call made no new Jira searches');
  } finally { fakeAtlassian.searchIssues = real; }
});

test('no output reads "a add"', async () => {
  assert.deepEqual(['drop', 'rename', 'not_null', 'type', 'add', 'other', 'modify'].map(A.changePhrase),
    ['a drop', 'a rename', 'a NOT NULL change', 'a type change', 'an addition', 'a change', 'a change']);
  assert.equal(A.changePhrase('add'), 'an addition');
  const r = await A.assessImpact(cat, 'orders', 'add a column');
  assert.doesNotMatch(JSON.stringify(r), /\ba add\b/i);
  assert.match(r.change, /^Add to orders/);
});

/** What the demo sites hold: catalogs written by v1.0 (no dialect, stmt, op, at, view indexes). */
function stripToV10(c) {
  const old = JSON.parse(JSON.stringify(c));
  delete old.dialect;
  for (const h of old.history) { delete h.stmt; delete h.at; delete h.op; delete h.fromType; delete h.toType; }
  for (const v of Object.values(old.views)) delete v.indexes;
  return old;
}

test('backward compatibility: a v1.0 catalog works in assessImpact, explainAsset and reviewMigration', async () => {
  const old = stripToV10(cat);
  const r = await A.assessImpact(old, 'payments.amount_cents', 'change type to bigint', { excludeKeys: own });
  assert.equal(r.risk.level, 'MEDIUM');
  assert.ok(r.alsoAffected.some((a) => a.object === 'refunds.amount_cents'));
  assert.equal((await A.assessImpact(old, 'orders', 'rename')).risk.level, 'HIGH');
  const e = await A.explainAsset(old, 'daily_revenue');
  assert.deepEqual(e.definition.indexes, []);
  assert.equal(e.owners.team, 'Data & Analytics team');
  const rev = await A.reviewMigration(old, 'ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;');
  assert.equal(rev.verdict.blocking, true);
  assert.equal(rev.dialect, 'postgres');
  const dropped = await A.reviewMigration(old, 'DROP MATERIALIZED VIEW daily_revenue; CREATE MATERIALIZED VIEW daily_revenue AS SELECT 1 FROM payments;');
  assert.equal(dropped.verdict.blocking, false);
});
