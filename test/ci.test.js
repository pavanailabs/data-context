// CI web trigger tests. Forge storage and the Jira layer are in-memory fakes; the service and
// the parser are real, so an append really lands in the (fake) catalog store.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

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
const calls = { admin: 0, canSee: 0 };
const fakeAtlassian = {
  runAs: (accountId, fn) => fn(),
  isJiraAdmin: async () => { calls.admin++; return false; },
  canUserSeeIssue: async () => { calls.canSee++; return false; }, // a web trigger has no user: must never matter
  searchIssues: async () => ({ issues: [] }),
  getIssue: async () => ({}), createIssues: async () => [], transitionToDone: async () => true, assignIssue: async () => {},
};
const fakeAnalysis = { reviewMigration: async () => ({}) };
const parserCalls = [];
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  if (request === '@forge/kvs') return fakeKvs;
  if (request === './atlassian') return fakeAtlassian;
  if (request === './analysis') return fakeAnalysis;
  if (request === './schema/parser') {
    const real = realLoad.call(this, request, ...rest);
    return { ...real, parseSql: (text, base, opts) => { parserCalls.push({ text, opts }); return real.parseSql(text, base, opts); } };
  }
  return realLoad.call(this, request, ...rest);
};

const { handler, extractIssueKeys, buildSql } = require('../src/ci');
const store = require('../src/store');
const S = require('../src/service');

const TOKEN = 'dctx_test-token-value';
const post = (body, headers = { Authorization: [`Bearer ${TOKEN}`], 'Content-Type': ['application/json'] }) => ({
  method: 'POST', path: '/x', userPath: '', headers, queryParameters: {}, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const push = (body, headers) => handler(post(body, headers));

test.beforeEach(async () => {
  kvData.clear();
  kvSecrets.clear();
  parserCalls.length = 0;
  calls.admin = 0; calls.canSee = 0;
  await store.setCiTokenHash(store.hashToken(TOKEN));
});

const FILE = { name: '006_payments_amount_bigint.sql', sql: '-- PLAT-1 widen\nCREATE TABLE a (id INT);' };

/* ------------------------------- auth ------------------------------- */

test('a missing, wrong, malformed or unconfigured token is unauthorized', async () => {
  const body = { mode: 'append', files: [FILE] };
  assert.deepEqual(await push(body, {}), { outputKey: 'unauthorized' });
  assert.deepEqual(await push(body, { Authorization: ['Bearer wrong'] }), { outputKey: 'unauthorized' });
  assert.deepEqual(await push(body, { Authorization: [TOKEN] }), { outputKey: 'unauthorized' }, 'needs the Bearer scheme');
  assert.deepEqual(await push(body, { Authorization: ['Basic abc'] }), { outputKey: 'unauthorized' });
  kvSecrets.clear(); // no token created yet
  assert.deepEqual(await push(body), { outputKey: 'unauthorized' });
  kvSecrets.set('ci:tokenHash', 'not-hex-and-short');
  assert.deepEqual(await push(body), { outputKey: 'unauthorized' }, 'a corrupt stored hash fails closed');
  assert.equal(await store.loadCatalog(), null, 'nothing was imported');
  assert.equal(await store.getLastPush(), null, 'unauthenticated calls are not recorded');
});

test('header names are matched case-insensitively and string values are accepted', async () => {
  assert.deepEqual(await push({ mode: 'append', files: [FILE] }, { authorization: `bearer ${TOKEN}` }), { outputKey: 'accepted' });
});

/* ------------------------------ propose ------------------------------ */

test('propose stores a CI proposal on the key from the branch, with the file marker, and never checks the user', async () => {
  const r = await push({ mode: 'propose', files: [FILE], branch: 'feature/PLAT-33514-bigint', title: 'Other PLAT-1 title' });
  assert.deepEqual(r, { outputKey: 'accepted' });
  const p = await S.getProposal('PLAT-33514');
  assert.equal(p.via, 'ci');
  assert.match(p.sql, /^-- file: 006_payments_amount_bigint\.sql\n-- PLAT-1 widen\nCREATE TABLE a/);
  assert.equal(await S.getProposal('PLAT-1'), null, 'only the first key gets the proposal');
  assert.equal(calls.canSee, 0);
  assert.equal(calls.admin, 0);
  assert.equal(await store.loadCatalog(), null, 'a proposal does not touch the catalog');
});

test('propose takes the key from the title when the branch has none, and an explicit issueKey wins', async () => {
  assert.deepEqual(await push({ mode: 'propose', files: [FILE], branch: 'main', title: 'PLAT-77: widen amount' }), { outputKey: 'accepted' });
  assert.ok(await S.getProposal('PLAT-77'));
  assert.deepEqual(await push({ mode: 'propose', files: [FILE], issueKey: 'abc-5', branch: 'feature/PLAT-1-x' }), { outputKey: 'accepted' });
  assert.ok(await S.getProposal('ABC-5'));
  assert.equal(await S.getProposal('PLAT-1'), null);
});

test('propose without any key is a bad request', async () => {
  assert.deepEqual(await push({ mode: 'propose', files: [FILE], branch: 'main', title: 'tidy up' }), { outputKey: 'bad-request' });
  assert.deepEqual([...kvData.keys()].filter((k) => k.startsWith('proposal:')), []);
});

test('a proposal over 200 KiB is too-large', async () => {
  const big = { name: 'big.sql', sql: `-- x\n${'a'.repeat(210 * 1024)}` };
  assert.deepEqual(await push({ mode: 'propose', files: [big], issueKey: 'PLAT-2' }), { outputKey: 'too-large' });
});

/* ------------------------------- append ------------------------------- */

test('append imports as a trusted append, links the branch key, and clears the proposals for those keys', async () => {
  await S.importSql({ sql: 'CREATE TABLE payments (id INT, amount_cents INT);\nCREATE TABLE doomed (id INT);', mode: 'replace' });
  await S.proposeMigration({ issueKey: 'PLAT-33514', sql: 'x', via: 'ci' });
  const r = await push({
    mode: 'append',
    files: [{ name: '006.sql', sql: 'ALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;' }, { name: '007.sql', sql: 'DROP TABLE doomed' }],
    branch: 'feature/PLAT-33514-bigint',
  });
  assert.deepEqual(r, { outputKey: 'accepted' });
  const last = parserCalls[parserCalls.length - 1];
  assert.deepEqual(last.opts.defaultIssueKeys, ['PLAT-33514']);
  assert.match(last.opts.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(last.text, /-- file: 006\.sql\nALTER TABLE payments[^;]*;\n\n-- file: 007\.sql\nDROP TABLE doomed\n;/);
  const cat = await store.loadCatalog();
  assert.equal(cat.tables.doomed, undefined, 'a trusted append may drop objects');
  assert.equal(await S.getProposal('PLAT-33514'), null);
  assert.equal(calls.admin, 0);
});

test('append works on an empty catalog and uses the title keys when the branch has none', async () => {
  assert.deepEqual(await push({ mode: 'append', files: [FILE], title: 'Fix PLAT-8 and PLAT-9' }), { outputKey: 'accepted' });
  assert.deepEqual(parserCalls[0].opts.defaultIssueKeys, ['PLAT-8', 'PLAT-9']);
  assert.ok((await store.loadCatalog()).tables.a);
});

/* ----------------------------- bad input ----------------------------- */

test('malformed JSON, wrong shapes and missing files are bad requests', async () => {
  assert.deepEqual(await push('{not json'), { outputKey: 'bad-request' });
  assert.deepEqual(await push(''), { outputKey: 'bad-request' });
  assert.deepEqual(await push('[1,2]'), { outputKey: 'bad-request' });
  assert.deepEqual(await push({ mode: 'append' }), { outputKey: 'bad-request' });
  assert.deepEqual(await push({ mode: 'append', files: [] }), { outputKey: 'bad-request' });
  assert.deepEqual(await push({ mode: 'append', files: [{ name: 'a.sql' }] }), { outputKey: 'bad-request' });
  assert.deepEqual(await push({ mode: 'append', files: [{ name: 'a.sql', sql: '   ' }] }), { outputKey: 'bad-request' });
  assert.deepEqual(await push({ mode: 'delete', files: [FILE] }), { outputKey: 'bad-request' });
  assert.equal(await store.loadCatalog(), null);
});

test('a body over 2 MB is too-large and is not parsed', async () => {
  const r = await push(`{"mode":"append","files":[{"name":"a.sql","sql":"${'x'.repeat(2 * 1024 * 1024)}"}]}`);
  assert.deepEqual(r, { outputKey: 'too-large' });
  assert.equal(parserCalls.length, 0);
});

test('an unexpected failure returns the fixed error output without leaking details', async () => {
  const realSet = fakeKvs.kvs.set;
  fakeKvs.kvs.set = async (k, v) => { if (String(k).startsWith('catalog:')) throw new Error('boom SECRET-SQL'); return realSet(k, v); };
  try {
    assert.deepEqual(await push({ mode: 'append', files: [FILE] }), { outputKey: 'error' });
  } finally {
    fakeKvs.kvs.set = realSet;
  }
});

/* ----------------------------- lastPush ----------------------------- */

test('lastPush records time, mode, file count and status, and nothing else', async () => {
  await push({ mode: 'append', files: [FILE, { name: 'b.sql', sql: 'CREATE TABLE b (id INT);' }], branch: 'feature/PLAT-1-SECRETWORD', title: 'SECRETTITLE' });
  const last = await store.getLastPush();
  assert.deepEqual(Object.keys(last).sort(), ['at', 'files', 'mode', 'status']);
  assert.equal(last.mode, 'append');
  assert.equal(last.files, 2);
  assert.equal(last.status, 'accepted');
  const stored = JSON.stringify(kvData.get('ci:lastPush'));
  assert.ok(!/SECRET|CREATE TABLE/.test(stored));
  await push('{bad');
  assert.equal((await store.getLastPush()).status, 'bad-request');
});

/* ------------------------------- helpers ------------------------------- */

test('extractIssueKeys prefers issueKey, then the branch, then the title', () => {
  assert.deepEqual(extractIssueKeys({ branch: 'feature/PLAT-33514-bigint' }), ['PLAT-33514']);
  assert.deepEqual(extractIssueKeys({ issueKey: 'ab-1', branch: 'feature/PLAT-2-x' }), ['AB-1']);
  assert.deepEqual(extractIssueKeys({ branch: 'main', title: 'PLAT-3 PLAT-3 DATA-4' }), ['PLAT-3', 'DATA-4']);
  assert.deepEqual(extractIssueKeys({ issueKey: 'bad key', branch: 'x' }), []);
});

test('buildSql flattens file names so a name cannot inject SQL after the marker', () => {
  const sql = buildSql([{ name: 'a.sql\nDROP TABLE payments;', sql: 'SELECT 1' }]);
  assert.match(sql, /^-- file: a\.sql DROP TABLE payments;\nSELECT 1/);
  assert.equal(buildSql([{ name: 'x', sql: 1 }]), null);
});

/* ------------------------- integrator additions ------------------------- */

test('lower-case branch names still yield the Jira key, upper-cased; upper-case keys win when present', () => {
  assert.deepEqual(extractIssueKeys({ branch: 'feature/plat-33514-bigint-amounts' }), ['PLAT-33514']);
  assert.deepEqual(extractIssueKeys({ branch: 'PLAT-7-x-plat-8' }), ['PLAT-7']);
  assert.deepEqual(extractIssueKeys({ branch: 'main', title: 'plat-9: widen amounts' }), ['PLAT-9']);
});

test('a repeated append of the same migration file changes nothing, and directories are stripped from file names', async () => {
  const file = { name: 'db/migrations/006_payments_amount_bigint.sql', sql: '-- PLAT-1 widen\nCREATE TABLE a (id INT);' };
  assert.deepEqual(await push({ mode: 'append', files: [file], branch: 'plat-1-x' }), { outputKey: 'accepted' });
  const first = await store.loadCatalog();
  assert.ok(first.history.every((h) => h.file === '006_payments_amount_bigint.sql'), 'history names the file, not its path');
  assert.deepEqual(await push({ mode: 'append', files: [file], branch: 'plat-1-x' }), { outputKey: 'accepted' });
  const second = await store.loadCatalog();
  assert.equal(second.history.length, first.history.length, 'the retry did not append the file twice');
});

test('buildSql adds a closing semicolon only when a file lacks one', () => {
  const sql = buildSql([
    { name: '006_a.sql', sql: 'BEGIN;\nALTER TABLE payments ALTER COLUMN amount_cents TYPE BIGINT;\nCOMMIT;\n\n' },
    { name: '007_b.sql', sql: 'CREATE TABLE gift_cards (id bigint)' },
  ]);
  assert.ok(!/;\s*;/.test(sql), 'no empty statement after a file that ends with a semicolon');
  assert.match(sql, /COMMIT;\n\n-- file: 007_b\.sql\n/);
  assert.match(sql, /CREATE TABLE gift_cards \(id bigint\)\n;\n$/);
});
