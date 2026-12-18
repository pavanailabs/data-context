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
    { id: '1', title: 'How do I use my card with Apple Pay', excerpt: 'refunds are processed within 3 days', url: 'x' },
    { id: '2', title: 'Payments data model', excerpt: 'payments.amount_cents is stored in minor units', url: 'y' },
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
