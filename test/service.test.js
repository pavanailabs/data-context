// Service, store and resolver tests. Forge storage, the Jira layer and the analysis module are
// replaced by in-memory fakes, so nothing here depends on Forge or on unfinished analysis work.
// The real parser is used, wrapped by a spy that records the options the service passes to it.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const crypto = require('node:crypto');

/* ------------------------------ fakes ------------------------------ */

const kvData = new Map();
const kvSecrets = new Map();
const fakeKvs = {
  kvs: {
    get: async (k) => (kvData.has(k) ? structuredClone(kvData.get(k)) : undefined),
    set: async (k, v) => { kvData.set(k, structuredClone(v)); },
    delete: async (k) => { kvData.delete(k); },
    getSecret: async (k) => kvSecrets.get(k),
    setSecret: async (k, v) => { kvSecrets.set(k, v); },
    deleteSecret: async (k) => { kvSecrets.delete(k); },
  },
};

const DEMO_ORDER = ['payments', 'refunds', 'revenue', 'incident', 'inflight-amount', 'inflight-name', 'incident-refunds'];
const state = { admin: false, adminCalls: 0, canSee: true, canSeeCalls: [], existingIssues: [] };
const fakeAtlassian = {
  runAs: (accountId, fn) => fn(),
  isJiraAdmin: async () => { state.adminCalls++; return state.admin; },
  canUserSeeIssue: async (key) => { state.canSeeCalls.push(key); return state.canSee; },
  searchIssues: async () => ({ issues: state.existingIssues, viaApp: false }),
  getIssue: async (key) => ({ key, summary: 'Migrate payments.amount_cents from integer to bigint', text: 'payments.amount_cents bigint', isOpen: false }),
  createIssues: async (project, items) => items.map((d) => `${project}-${DEMO_ORDER.indexOf(d.ref) + 1}`),
  transitionToDone: async () => true,
  assignIssue: async () => {},
  listProjects: async () => [],
};

const analysisCalls = { review: [], impact: [] };
const fakeAnalysis = {
  reviewMigration: async (catalog, sql, opts) => { analysisCalls.review.push({ catalog, sql, opts }); return { verdict: { blocking: false, headline: 'fake review' }, fake: true }; },
  assessImpact: async (catalog, input, change, opts) => { analysisCalls.impact.push({ input, change, opts }); return { asset: input, risk: { level: 'LOW' } }; },
  listAssets: () => ({ tables: [] }),
  explainAsset: async () => ({}),
  findAssetsInText: () => [{ id: 'payments.amount_cents' }, { id: 'orders' }],
  normaliseChange: () => 'type',
  mentionsAsset: (text, asset) => asset.id === 'payments.amount_cents',
};

const parserCalls = [];
const fakeApi = { webTrigger: { getUrl: async (key) => `https://example.test/webtrigger/${key}` } };
class FakeResolver {
  constructor() { this.defs = {}; }
  define(name, fn) { this.defs[name] = fn; }
  getDefinitions() { return this.defs; }
}

const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === '@forge/kvs') return fakeKvs;
  if (request === './atlassian') return fakeAtlassian;
  if (request === './analysis') return fakeAnalysis;
  if (request === '@forge/api') return fakeApi;
  if (request === '@forge/resolver') return { default: FakeResolver };
  if (request === './schema/parser') {
    const real = realLoad.call(this, request, ...rest);
    return { ...real, parseSql: (text, base, opts) => { parserCalls.push(opts); return real.parseSql(text, base, opts); } };
  }
  return realLoad.call(this, request, ...rest);
};

const S = require('../src/service');
const store = require('../src/store');
const sample = require('../src/schema/sample');
const resolvers = require('../src/resolvers').handler;

test.beforeEach(() => {
  kvData.clear();
  kvSecrets.clear();
  parserCalls.length = 0;
  analysisCalls.review.length = 0;
  analysisCalls.impact.length = 0;
  Object.assign(state, { admin: false, adminCalls: 0, canSee: true, canSeeCalls: [], existingIssues: [] });
});

const BASE = `
-- file: 001.sql
-- owner: Payments team
CREATE TABLE payments (id BIGINT PRIMARY KEY, amount INTEGER NOT NULL);
-- owner: Data team
CREATE VIEW v_rev AS SELECT id FROM payments;
CREATE TABLE old_t (id BIGINT PRIMARY KEY);
`;

async function seeded() {
  const r = await S.importSql({ sql: BASE });
  assert.equal(r.mode, 'replace');
  return r;
}

/* ------------------------- mode and `at` -------------------------- */

test('mode defaults to replace on an empty store and to append once a catalog exists', async () => {
  const first = await S.importSql({ sql: BASE });
  assert.equal(first.mode, 'replace');
  const second = await S.importSql({ sql: 'ALTER TABLE payments ADD COLUMN note TEXT;' });
  assert.equal(second.mode, 'append');
  assert.ok((await store.loadCatalog()).tables.payments.columns.some((c) => c.name === 'note'), 'the new column was appended, not replaced');
  state.admin = true;
  const forced = await S.importSql({ sql: 'CREATE TABLE only_one (id INT);', mode: 'replace' });
  assert.equal(forced.mode, 'replace');
  assert.deepEqual(Object.keys((await store.loadCatalog()).tables), ['only_one']);
});

test('an explicit append on an empty store is the first import: no refusal, no crash, no admin lookup', async () => {
  const r = await S.importSql({ sql: BASE, mode: 'append' });
  assert.equal(r.error, undefined);
  assert.equal(r.mode, 'append');
  assert.equal(r.tables, 2);
  assert.equal(state.adminCalls, 0);
  assert.match(parserCalls[0].at, /^\d{4}-/, 'it still counts as an append');
  assert.ok((await store.loadCatalog()).tables.payments);
});

test('an append that only contains drops on an empty store is not refused either', async () => {
  const r = await S.importSql({ sql: 'DROP TABLE nothing_here;', mode: 'append' });
  assert.equal(r.error, undefined);
  assert.equal(state.adminCalls, 0);
});

test('`at` is stamped only on appends, and defaultIssueKeys are passed through', async () => {
  await S.importSql({ sql: BASE });
  assert.equal('at' in parserCalls[0], false, 'replace imports carry no date');
  await S.importSql({ sql: 'ALTER TABLE payments ADD COLUMN note TEXT;', defaultIssueKeys: ['PLAT-1'] });
  const opts = parserCalls[1];
  assert.match(opts.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(opts.defaultIssueKeys, ['PLAT-1']);
  await S.importSql({ sql: 'CREATE TABLE x (id INT);', mode: 'replace', trusted: true });
  assert.equal('at' in parserCalls[2], false);
  assert.equal('defaultIssueKeys' in parserCalls[2], false, 'omitted when there are none');
});

/* --------------------------- governance --------------------------- */

test('a non-admin append that drops a table is refused, and nothing is saved', async () => {
  await seeded();
  const r = await S.importSql({ sql: 'DROP TABLE old_t;' });
  assert.match(r.error, /table old_t/);
  assert.match(r.error, /Jira administrator/);
  assert.match(r.error, /CI connector/);
  assert.ok((await store.loadCatalog()).tables.old_t, 'the catalog is unchanged');
});

test('a non-admin append that drops a view is refused', async () => {
  await seeded();
  assert.match((await S.importSql({ sql: 'DROP VIEW v_rev;' })).error, /view v_rev/);
});

test('dropping and re-creating a view in one append is allowed without an admin check', async () => {
  await seeded();
  state.adminCalls = 0;
  const r = await S.importSql({ sql: 'DROP VIEW v_rev;\n-- owner: Data team\nCREATE VIEW v_rev AS SELECT id, amount FROM payments;' });
  assert.equal(r.error, undefined);
  assert.equal(state.adminCalls, 0, 'isJiraAdmin is only called when there is a violation');
  assert.equal((await store.loadCatalog()).views.v_rev.owner, 'Data team');
});

test('a view re-created without an owner comment is not treated as a transfer', async () => {
  await seeded();
  const r = await S.importSql({ sql: 'DROP VIEW v_rev;\nCREATE VIEW v_rev AS SELECT id FROM payments;' });
  assert.equal(r.error, undefined);
});

test('changing an existing owner is refused for a non-admin, naming both teams', async () => {
  await seeded();
  const r = await S.importSql({ sql: "COMMENT ON TABLE payments IS 'owner: Growth team';" });
  assert.match(r.error, /payments/);
  assert.match(r.error, /Payments team → Growth team/);
  assert.equal((await store.loadCatalog()).tables.payments.owner, 'Payments team');
});

test('filling in a missing owner is not a change', async () => {
  await seeded();
  const r = await S.importSql({ sql: "COMMENT ON TABLE old_t IS 'owner: Legacy team';" });
  assert.equal(r.error, undefined);
});

test('admins can drop objects and change owners from an append', async () => {
  await seeded();
  state.admin = true;
  const r = await S.importSql({ sql: "DROP TABLE old_t;\nCOMMENT ON TABLE payments IS 'owner: Growth team';" });
  assert.equal(r.error, undefined);
  const cat = await store.loadCatalog();
  assert.equal(cat.tables.old_t, undefined);
  assert.equal(cat.tables.payments.owner, 'Growth team');
});

test('trusted callers (CI, demo) are exempt and never trigger an admin lookup', async () => {
  await seeded();
  state.adminCalls = 0;
  const r = await S.importSql({ sql: 'DROP TABLE old_t;', mode: 'append', trusted: true });
  assert.equal(r.error, undefined);
  assert.equal(state.adminCalls, 0);
});

test('renaming a table is allowed for a non-admin', async () => {
  await seeded();
  state.adminCalls = 0;
  const r = await S.importSql({ sql: 'ALTER TABLE old_t RENAME TO older_t;' });
  assert.equal(r.error, undefined);
  assert.equal(state.adminCalls, 0);
  assert.ok((await store.loadCatalog()).tables.older_t);
});

test('replacing the whole schema still needs an admin once a catalog exists', async () => {
  await seeded();
  assert.match((await S.importSql({ sql: 'CREATE TABLE z (id INT);', mode: 'replace' })).error, /Only Jira administrators/);
});

/* ----------------------------- proposals ----------------------------- */

test('a proposal round-trips with exactly five fields, and the review is never stored', async () => {
  await seeded();
  const r = await S.proposeMigration({ issueKey: 'plat-9', sql: 'ALTER TABLE payments ADD COLUMN x INT;', source: '006.sql', via: 'agent' });
  assert.equal(r.stored, true);
  assert.equal(r.issueKey, 'PLAT-9');
  assert.deepEqual(r.review, { verdict: { blocking: false, headline: 'fake review' }, fake: true });
  assert.deepEqual(state.canSeeCalls, ['PLAT-9']);
  assert.equal(analysisCalls.review[0].opts.issueKey, 'PLAT-9');

  const got = await S.getProposal('PLAT-9');
  assert.deepEqual(Object.keys(got).sort(), ['at', 'issueKey', 'source', 'sql', 'via']);
  assert.equal(got.via, 'agent');
  assert.equal(got.at, r.at);
  assert.equal(JSON.stringify([...kvData.values()]).includes('fake review'), false);

  await S.clearProposal('plat-9');
  assert.equal(await S.getProposal('PLAT-9'), null);
});

test('proposals are capped at 200 KiB of SQL', async () => {
  const exactly = 'x'.repeat(200 * 1024);
  const ok = await S.proposeMigration({ issueKey: 'PLAT-1', sql: exactly, via: 'ci' });
  assert.equal(ok.stored, true);
  const tooBig = await S.proposeMigration({ issueKey: 'PLAT-2', sql: `${exactly}x`, via: 'ci' });
  assert.match(tooBig.error, /too large/);
  assert.equal(tooBig.code, 'too_large');
  assert.equal(await S.getProposal('PLAT-2'), null);
  // The store enforces the cap too, and counts bytes rather than characters.
  await assert.rejects(store.setProposal({ issueKey: 'PLAT-3', sql: 'é'.repeat(101 * 1024), at: 'now' }), /too large/);
});

test('propose refuses when the user cannot see the work item, and stores nothing', async () => {
  state.canSee = false;
  const r = await S.proposeMigration({ issueKey: 'SECRET-1', sql: 'CREATE TABLE a (id INT);', via: 'agent' });
  assert.match(r.error, /not found, or you do not have permission/);
  assert.equal(r.code, 'not_visible');
  assert.equal(await S.getProposal('SECRET-1'), null);
  assert.equal(analysisCalls.review.length, 0, 'no review is computed for a work item the user cannot see');
});

test('CI and demo proposals skip the user check and the review', async () => {
  state.canSee = false;
  const r = await S.proposeMigration({ issueKey: 'PLAT-5', sql: 'CREATE TABLE a (id INT);', via: 'ci' });
  assert.equal(r.stored, true);
  assert.equal(r.review, null);
  assert.deepEqual(state.canSeeCalls, []);
  assert.equal((await S.getProposal('PLAT-5')).via, 'ci');
});

test('propose rejects a bad key and empty SQL', async () => {
  assert.equal((await S.proposeMigration({ issueKey: 'nope', sql: 'x', via: 'ci' })).code, 'bad_request');
  assert.equal((await S.proposeMigration({ issueKey: 'PLAT-1', sql: '  ', via: 'ci' })).code, 'bad_request');
});

test('reviewSql lints against an empty catalog when nothing is imported', async () => {
  const r = await S.reviewSql({ sql: 'CREATE TABLE a (id INT);', issueKey: 'plat-1' });
  assert.equal(r.fake, true);
  assert.equal(analysisCalls.review[0].catalog, null);
  assert.equal(analysisCalls.review[0].opts.issueKey, 'PLAT-1');
  assert.match((await S.reviewSql({ sql: '' })).error, /No SQL/);
});

/* ---------------------------- replacePreview ---------------------------- */

test('replacePreview lists what a replace would remove, keep and add, without saving', async () => {
  await seeded();
  const current = await store.loadCatalog();
  const before = JSON.stringify([...kvData.entries()]);
  const p = S.replacePreview(current, 'CREATE TABLE payments (id INT);\nCREATE TABLE brand_new (id INT);');
  assert.deepEqual(p, { removedTables: ['old_t'], removedViews: ['v_rev'], keptTables: 1, newTables: ['brand_new'] });
  assert.equal(JSON.stringify([...kvData.entries()]), before);
  assert.deepEqual(S.replacePreview(null, 'CREATE TABLE a (id INT);'), { removedTables: [], removedViews: [], keptTables: 0, newTables: ['a'] });
});

/* ------------------------------ changeLabel ------------------------------ */

test('changeLabel gives a phrase that reads after "is ..." in the panel', () => {
  assert.equal(S.changeLabel('type'), 'a type change');
  assert.equal(S.changeLabel('rename'), 'a rename');
  assert.equal(S.changeLabel('drop'), 'a drop');
  assert.equal(S.changeLabel('add'), 'an addition');
  assert.equal(S.changeLabel('not_null'), 'a NOT NULL change');
  assert.equal(S.changeLabel('modify'), null);
  assert.equal(S.changeLabel(null), null);
});

/* -------------------------------- demo -------------------------------- */

test('loadDemo seeds the naive migration on the bigint work item and clears older proposals', async () => {
  state.admin = true;
  await store.setProposal({ issueKey: 'DEMO-1', sql: 'old', via: 'agent', at: 'then' });
  await store.setProposal({ issueKey: 'DEMO-5', sql: 'older', via: 'agent', at: 'then' });
  const r = await S.loadDemo('DEMO', 'acc-1');
  assert.equal(r.error, undefined);
  assert.equal(await S.getProposal('DEMO-1'), null, 'proposals on other demo items are cleared');
  const p = await S.getProposal(r.workItems['inflight-amount']);
  assert.equal(p.via, 'demo');
  assert.equal(p.issueKey, 'DEMO-5');
  assert.equal(p.sql, sample.renderProposal(r.workItems));
  assert.match(p.sql, /-- file: 006_payments_amount_bigint\.sql/);
  assert.match(p.sql, /-- DEMO-5 large B2B invoices overflow 32-bit integers/);
  assert.match(p.sql, /ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;/);
  assert.ok(!p.sql.includes('{{'));
  assert.equal(state.canSeeCalls.length, 0, 'the demo is trusted');
});

test('the demo proposals parse cleanly on top of the demo catalog', () => {
  const { parseSql } = require('../src/schema/parser');
  const keys = Object.fromEntries(DEMO_ORDER.map((ref, i) => [ref, `K-${i + 1}`]));
  const cat = parseSql(sample.renderMigrations(keys));
  for (const template of [sample.DEMO_PROPOSAL_SQL, sample.DEMO_FIXED_PROPOSAL_SQL]) {
    const next = parseSql(sample.renderProposal(keys, template), cat);
    assert.equal(next.stats.skipped, cat.stats.skipped);
  }
});

/* ------------------------------ resolvers ------------------------------ */

const req = (payload, extra = {}) => ({ payload, context: { accountId: 'acc-1', ...extra } });

test('the importSql resolver passes a valid issueKey as defaultIssueKeys and ignores an invalid one', async () => {
  const r = await resolvers.importSql(req({ sql: BASE, mode: 'append', issueKey: 'plat-12' }));
  assert.equal(r.error, undefined);
  assert.deepEqual(parserCalls[0].defaultIssueKeys, ['PLAT-12']);
  await resolvers.importSql(req({ sql: 'CREATE TABLE q (id INT);', issueKey: 'not a key' }));
  assert.equal('defaultIssueKeys' in parserCalls[1], false);
  await resolvers.importSql(req({ sql: 'CREATE TABLE r (id INT);' }));
  assert.equal('defaultIssueKeys' in parserCalls[2], false);
});

test('the review resolver passes issueKey as opts.issueKey', async () => {
  await resolvers.review(req({ sql: 'CREATE TABLE a (id INT);', issueKey: 'plat-3' }));
  assert.equal(analysisCalls.review[0].opts.issueKey, 'PLAT-3');
});

test('connectInfo and rotateToken are admin only', async () => {
  state.admin = false;
  assert.match((await resolvers.connectInfo(req({}))).error, /Only Jira administrators/);
  assert.match((await resolvers.rotateToken(req({}))).error, /Only Jira administrators/);
  assert.equal(kvSecrets.size, 0);
});

test('rotateToken returns a dctx_ token once and stores only its SHA-256 hash as a secret', async () => {
  state.admin = true;
  assert.equal((await resolvers.getSummary(req({}))).ciConfigured, false);
  const { token } = await resolvers.rotateToken(req({}));
  assert.match(token, /^dctx_[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  assert.equal(kvSecrets.get('ci:tokenHash'), hash);
  assert.equal(JSON.stringify([...kvData.entries(), ...kvSecrets.entries()]).includes(token), false, 'the plaintext is not stored');
  assert.equal((await resolvers.getSummary(req({}))).ciConfigured, true);
  const second = await resolvers.rotateToken(req({}));
  assert.notEqual(second.token, token);
  assert.notEqual(kvSecrets.get('ci:tokenHash'), hash, 'rotating replaces the old token');
});

test('connectInfo returns the web trigger URL, MCP URL and the last push', async () => {
  state.admin = true;
  await store.setLastPush({ at: '2026-12-20T10:00:00.000Z', mode: 'append', files: 2, status: 'accepted', sql: 'LEAK', branch: 'LEAK' });
  const info = await resolvers.connectInfo(req({}));
  assert.equal(info.url, 'https://example.test/webtrigger/ci-webtrigger');
  assert.equal(info.hasToken, false);
  assert.equal(info.mcpUrl, 'https://mcp.atlassian.com/forge/ff05f046-38d0-45e9-a777-640f2c5bb1cc');
  assert.deepEqual(info.lastPush, { at: '2026-12-20T10:00:00.000Z', mode: 'append', files: 2, status: 'accepted' });
});

test('review and replacePreview resolvers work with and without a catalog', async () => {
  const r = await resolvers.review(req({ sql: 'CREATE TABLE a (id INT);' }));
  assert.equal(r.fake, true);
  assert.equal(analysisCalls.review[0].catalog, null);
  await seeded();
  const p = await resolvers.replacePreview(req({ sql: 'CREATE TABLE payments (id INT);' }));
  assert.deepEqual(p.removedTables, ['old_t']);
});

test('issueAssets shares one workCache and returns changeLabel and a fresh review for the proposal', async () => {
  await seeded();
  await S.proposeMigration({ issueKey: 'PLAT-7', sql: 'ALTER TABLE payments ALTER COLUMN amount TYPE BIGINT;', source: '006.sql', via: 'ci' });
  analysisCalls.review.length = 0;
  const out = await resolvers.issueAssets(req({}, { extension: { issue: { key: 'PLAT-7' } } }));
  assert.equal(out.issueKey, 'PLAT-7');
  assert.equal(out.change, 'type');
  assert.equal(out.changeLabel, 'a type change');
  assert.equal(out.results.length, 2);
  assert.equal(out.results[0].primary, true);
  assert.equal(out.proposal.via, 'ci');
  assert.equal(out.proposal.source, '006.sql');
  assert.equal(out.proposal.review.fake, true);

  const caches = [...analysisCalls.impact.map((c) => c.opts.workCache), analysisCalls.review[0].opts.workCache];
  assert.ok(caches[0] instanceof Map);
  assert.ok(caches.every((c) => c === caches[0]), 'one Map across assessments and the review');
  assert.deepEqual(analysisCalls.review[0].opts.excludeKeys, ['PLAT-7']);
  assert.deepEqual(analysisCalls.impact[0].opts.excludeKeys, ['PLAT-7']);
});

test('issueAssets has a null proposal when none is attached', async () => {
  await seeded();
  const out = await resolvers.issueAssets(req({}, { extension: { issue: { key: 'PLAT-8' } } }));
  assert.equal(out.proposal, null);
  assert.equal(analysisCalls.review.length, 0);
});
