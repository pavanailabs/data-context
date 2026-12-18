// When the user has not granted consent, reads fall back to the app identity, and every work
// item read that way must be filtered by the *calling user's* Browse permission.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const issue = (id, key) => ({ id: String(id), key, fields: { summary: key, status: { statusCategory: { key: 'new' } }, issuetype: { name: 'Story' } } });

let permissionCheck; // (body) => response
let calls;
const fakeApi = {
  route: (strings, ...vals) => strings.reduce((out, s, i) => out + s + (i < vals.length ? vals[i] : ''), ''),
  asUser: () => ({ requestJira: async (path) => { calls.push(['user', path]); return json(401, {}); }, requestConfluence: async () => json(401, {}) }),
  asApp: () => ({
    requestJira: async (path, init) => {
      calls.push(['app', path]);
      if (path === '/rest/api/3/permissions/check') return permissionCheck(JSON.parse(init.body));
      if (path === '/rest/api/3/serverInfo') return json(200, { baseUrl: 'https://example.test' });
      if (path.startsWith('/rest/api/3/issue/')) return json(200, issue(2, 'KAN-2'));
      if (path.startsWith('/rest/api/3/issue')) return json(201, {});
      return json(200, { issues: [issue(1, 'KAN-1'), issue(2, 'KAN-2'), issue(3, 'KAN-3')] });
    },
    requestConfluence: async () => json(200, { results: [{ content: { id: '9', title: 'secret' } }] }),
  }),
};
const realLoad = Module._load;
Module._load = function load(request, ...rest) {
  return request === '@forge/api' ? fakeApi : realLoad.call(this, request, ...rest);
};
const J = require('../src/atlassian');

test.beforeEach(() => {
  calls = [];
  permissionCheck = (body) => json(200, { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [1, 3], projects: [] }], globalPermissions: [] });
});

test('app-identity search results are limited to what the calling user can browse', async () => {
  let sent;
  permissionCheck = (body) => { sent = body; return json(200, { projectPermissions: [{ permission: 'BROWSE_PROJECTS', issues: [1, 3], projects: [] }] }); };
  const r = await J.runAs('acc-1', () => J.searchIssues('text ~ "orders"'));
  assert.equal(r.viaApp, true);
  assert.deepEqual(r.issues.map((i) => i.key), ['KAN-1', 'KAN-3']);
  assert.equal(sent.accountId, 'acc-1');
  assert.deepEqual(sent.projectPermissions[0].issues, [1, 2, 3]);
});

test('fails closed with no known user or when the check errors', async () => {
  assert.deepEqual((await J.runAs(null, () => J.searchIssues('x'))).issues, []);
  permissionCheck = () => json(500, {});
  assert.deepEqual((await J.runAs('acc-1', () => J.searchIssues('x'))).issues, []);
});

test('a single work item the user cannot see is reported as not found', async () => {
  await assert.rejects(J.runAs('acc-1', () => J.getIssue('KAN-2')), /not found or you do not have permission/);
});

test('admin checks use the calling user, never the app', async () => {
  permissionCheck = (body) => json(200, { globalPermissions: body.accountId === 'admin-1' ? ['ADMINISTER'] : [] });
  assert.equal(await J.runAs('admin-1', () => J.isJiraAdmin()), true);
  assert.equal(await J.runAs('dev-1', () => J.isJiraAdmin()), false);
  assert.equal(await J.runAs(null, () => J.isJiraAdmin()), false);
});

test('writes and Confluence reads never fall back to the app identity', async () => {
  await assert.rejects(J.runAs('acc-1', () => J.assignIssue('KAN-1', 'acc-1')), /401/);
  assert.equal(await J.runAs('acc-1', () => J.searchPages('text ~ "x"')), null);
  assert.ok(!calls.some(([who, path]) => who === 'app' && path.includes('/assignee')));
});
