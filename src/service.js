/**
 * Use-cases shared by the Rovo/MCP actions and the UI resolvers.
 */
const { parseSql } = require('./schema/parser');
const { DEMO_ISSUES, DEMO_PROPOSAL_REF, renderMigrations, renderProposal } = require('./schema/sample');
const { saveCatalog, loadCatalog, getProposal: loadProposal, setProposal, deleteProposal, MAX_PROPOSAL_SQL } = require('./store');
const { searchIssues, getIssue, createIssues, isJiraAdmin, canUserSeeIssue, transitionToDone, assignIssue } = require('./atlassian');
// Required as a namespace (not destructured) so reviewMigration is looked up at call time.
const analysis = require('./analysis');

const MAX_SQL = 4 * 1024 * 1024; // actions accept up to 5 MB; keep headroom
const ISSUE_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/;

const normaliseKey = (key) => String(key || '').trim().toUpperCase();

/* ------------------------------------------------------------------ */
/* Governance: what a non-admin append may not do                      */
/* ------------------------------------------------------------------ */

/**
 * Compare the catalog before and after an append. Returns the things only an admin (or the
 * CI connector, which reflects code that already merged) may do:
 *  - removed: tables or views that existed and are gone. A renamed table is not gone, and a
 *    view that is dropped and re-created in the same SQL is still there afterwards.
 *  - reowned: objects whose existing owner now names someone else. An owner that is merely
 *    missing afterwards is not treated as a transfer.
 */
function governanceViolations(before, after) {
  const renamedFrom = new Set(Object.values(after.tables || {}).flatMap((t) => t.previousNames || []));
  const removed = [];
  for (const key of Object.keys(before.tables || {})) {
    if (!after.tables?.[key] && !renamedFrom.has(key)) removed.push(`table ${key}`);
  }
  for (const key of Object.keys(before.views || {})) {
    if (!after.views?.[key]) removed.push(`view ${key}`);
  }
  const reowned = [];
  for (const group of ['tables', 'views']) {
    for (const [key, b] of Object.entries(before[group] || {})) {
      const a = after[group]?.[key];
      if (a && b.owner && a.owner && a.owner !== b.owner) reowned.push(`${group === 'tables' ? 'table' : 'view'} ${key} (${b.owner} → ${a.owner})`);
    }
  }
  return { removed, reowned };
}

function governanceMessage({ removed, reowned }) {
  const parts = [];
  if (removed.length) parts.push(`remove ${removed.join(', ')}`);
  if (reowned.length) parts.push(`change the owner of ${reowned.join(', ')}`);
  return `This migration would ${parts.join(' and ')}. Removing objects or changing owners from an append needs a Jira administrator, or the CI connector once the migration is merged.`;
}

/**
 * Import SQL into the catalog.
 * mode "replace": the SQL describes the whole schema (dump, or all migrations in order).
 * mode "append":  the SQL is new migrations applied on top of what is already imported.
 * When mode is omitted it is "append" if a catalog exists, else "replace" (first-time setup).
 * `defaultIssueKeys` link statements that carry no Jira key of their own (CI passes the keys
 * found in the branch name or PR title).
 */
async function importSql({ sql, mode, source, trusted, defaultIssueKeys }) {
  const text = String(sql || '');
  if (!text.trim()) return { error: 'No SQL was provided.' };
  if (text.length > MAX_SQL) return { error: `SQL is too large (${Math.round(text.length / 1024)} KiB); split it into several syncs with mode "append".` };

  const current = await loadCatalog();
  const requested = String(mode || '').toLowerCase();
  const m = requested ? (requested.startsWith('a') ? 'append' : 'replace') : (current ? 'append' : 'replace');

  // Policy: anyone signed in can append migrations; replacing the whole catalog needs a Jira
  // admin, unless nothing has been imported yet (first-time setup).
  if (m === 'replace' && current && !trusted && !(await isJiraAdmin())) {
    return { error: 'Only Jira administrators can replace the whole schema. Use mode "append" to add new migrations.' };
  }
  const existing = m === 'append' ? current : null;
  const before = existing ? (existing.history || []).length : 0;
  const now = new Date().toISOString();
  // `at` marks history entries as appended on this date (used to flag stale docs). Replace and
  // demo imports describe the past, so they carry no date.
  const parseOpts = { source: source || null, ...(m === 'append' ? { at: now } : {}), ...(defaultIssueKeys?.length ? { defaultIssueKeys } : {}) };
  const catalog = parseSql(text, existing, parseOpts);

  // Governance runs on the parsed result, so it judges what the SQL does, not how it reads.
  // isJiraAdmin() is only called when there is something to forbid.
  if (m === 'append' && existing && !trusted) {
    const violations = governanceViolations(existing, catalog);
    if (violations.removed.length || violations.reowned.length) {
      if (!(await isJiraAdmin())) return { error: governanceMessage(violations) };
    }
  }

  catalog.updatedAt = now;
  const label = source || (m === 'append' ? 'appended migration' : 'pasted schema');
  catalog.sources = [...(m === 'append' ? existing?.sources || [] : []), { label, mode: m, at: catalog.updatedAt, statements: catalog.stats.statements - (existing?.stats?.statements || 0) }].slice(-20);
  await saveCatalog(catalog);

  const changes = (catalog.history || []).slice(before);
  return {
    mode: m,
    tables: Object.keys(catalog.tables).length,
    views: Object.keys(catalog.views).length,
    statementsRead: catalog.stats.statements,
    statementsUnderstood: catalog.stats.understood,
    statementsSkipped: catalog.stats.skipped,
    skippedExamples: catalog.skippedSamples || [],
    changesRecorded: changes.length,
    latestChanges: changes.slice(-10).map((h) => h.detail),
  };
}

/**
 * What a "replace" would do to the current catalog, without saving anything.
 * Pure: the resolver loads the catalog and passes it in.
 */
function replacePreview(currentCatalog, sql) {
  const next = parseSql(String(sql || ''), null, {});
  const names = (catalog, group) => Object.keys(catalog?.[group] || {});
  const nextTables = new Set(names(next, 'tables'));
  const nextViews = new Set(names(next, 'views'));
  const currentTables = names(currentCatalog, 'tables');
  return {
    removedTables: currentTables.filter((t) => !nextTables.has(t)).sort(),
    removedViews: names(currentCatalog, 'views').filter((v) => !nextViews.has(v)).sort(),
    keptTables: currentTables.filter((t) => nextTables.has(t)).length,
    newTables: [...nextTables].filter((t) => !currentTables.includes(t)).sort(),
  };
}

/* ------------------------------------------------------------------ */
/* Review and proposals                                                */
/* ------------------------------------------------------------------ */

/** Review a migration against the current catalog (or an empty one when nothing is imported). */
async function reviewSql({ sql, issueKey, source, workCache, excludeKeys }) {
  const text = String(sql || '');
  if (!text.trim()) return { error: 'No SQL was provided.' };
  if (text.length > MAX_SQL) return { error: `SQL is too large (${Math.round(text.length / 1024)} KiB). Review one migration at a time.` };
  const key = issueKey ? normaliseKey(issueKey) : undefined;
  return analysis.reviewMigration(await loadCatalog(), text, { issueKey: key, source: source || undefined, workCache, excludeKeys });
}

/**
 * Attach a migration to a Jira work item so reviewers see it on the Data impact panel.
 * Only { issueKey, sql, source, via, at } is stored; the review is never stored because each
 * viewer must get one computed with their own permissions.
 *  via 'agent' | 'ui': the calling user must be able to see the work item (no app fallback).
 *  via 'ci' | 'demo':  trusted, no user is present. CI also skips the review (nobody reads it).
 */
async function proposeMigration({ issueKey, sql, source, via }) {
  const key = normaliseKey(issueKey);
  if (!ISSUE_KEY.test(key)) return { error: 'Give the Jira work item key to attach the migration to, e.g. PLAT-123.', code: 'bad_request' };
  const text = String(sql || '');
  if (!text.trim()) return { error: 'No SQL was provided.', code: 'bad_request' };
  if (Buffer.byteLength(text, 'utf8') > MAX_PROPOSAL_SQL) {
    return { error: `The migration is too large to attach (${Math.round(Buffer.byteLength(text, 'utf8') / 1024)} KiB; the limit is ${MAX_PROPOSAL_SQL / 1024} KiB).`, code: 'too_large' };
  }
  const trustedVia = via === 'ci' || via === 'demo';
  if (!trustedVia && !(await canUserSeeIssue(key))) {
    return { error: `Work item ${key} was not found, or you do not have permission to see it. Data Context only attaches migrations to work items you can open.`, code: 'not_visible' };
  }
  const at = new Date().toISOString();
  await setProposal({ issueKey: key, sql: text, source: source || null, via: via || 'agent', at });
  const review = trustedVia ? null : await reviewSql({ sql: text, issueKey: key, source });
  return { issueKey: key, stored: true, at, review };
}

const getProposal = (issueKey) => loadProposal(normaliseKey(issueKey));
const clearProposal = (issueKey) => deleteProposal(normaliseKey(issueKey));

/** The grammatical phrase the Data impact panel uses for an inferred change kind. */
function changeLabel(kind) {
  return { type: 'a type change', rename: 'a rename', drop: 'a drop', add: 'an addition', not_null: 'a NOT NULL change' }[kind] || null;
}

/**
 * Create the demo work items in a project (reusing ones that already exist) and import the
 * demo migrations with their real issue keys.
 */
async function loadDemo(projectKey, by) {
  if (!projectKey) return { error: 'Choose a Jira project for the demo work items.' };
  if ((await loadCatalog()) && !(await isJiraAdmin())) return { error: 'Only Jira administrators can replace the imported schema with the demo.' };
  const keyByRef = {};
  // Reuse demo items created earlier so loading twice does not duplicate them.
  const { issues: existing } = await searchIssues(`project = "${projectKey.replace(/"/g, '')}" AND labels = data-context-demo`, 50);
  for (const d of DEMO_ISSUES) {
    const hit = existing.find((i) => i.summary === d.summary);
    if (hit) keyByRef[d.ref] = hit.key;
  }
  const missing = DEMO_ISSUES.filter((d) => !keyByRef[d.ref]);
  if (missing.length) {
    const keys = await createIssues(projectKey, missing);
    missing.forEach((d, i) => { if (keys[i]) keyByRef[d.ref] = keys[i]; });
  }
  // Assign the demo items to the person loading the demo, so owners are a real person
  // rather than whatever default assignee the project has.
  if (by) {
    await Promise.all(Object.values(keyByRef).map((k) => assignIssue(k, by).catch((e) => console.warn('[demo] assign failed', k, e.message))));
  }

  // Past work (delivered stories, resolved incidents) is closed so that only the genuinely
  // in-flight items show up as "open work" in impact assessments. Status is read per item
  // (not via search) because newly created items are not searchable for a few seconds.
  const notClosed = [];
  for (const d of DEMO_ISSUES.filter((x) => x.done && keyByRef[x.ref])) {
    const key = keyByRef[d.ref];
    const current = await getIssue(key).catch(() => null);
    if (current && !current.isOpen) continue;
    const ok = await transitionToDone(key).catch((e) => { console.warn('[demo] transition failed', key, e.message); return false; });
    if (!ok) notClosed.push(key);
  }

  const result = await importSql({ sql: renderMigrations(keyByRef), mode: 'replace', source: 'Demo: e-commerce migrations 001–005', trusted: true });

  // Reloading the demo starts the story over: drop proposals left on the demo items, then
  // attach the naive bigint migration (the review will catch that Postgres refuses it).
  if (!result.error) {
    await Promise.all(Object.values(keyByRef).map((k) => clearProposal(k).catch((e) => console.warn('[demo] clear proposal failed', k, e.message))));
    const target = keyByRef[DEMO_PROPOSAL_REF];
    if (target) {
      const seeded = await proposeMigration({ issueKey: target, sql: renderProposal(keyByRef), source: '006_payments_amount_bigint.sql', via: 'demo' });
      if (seeded.error) console.warn('[demo] could not seed the demo proposal:', seeded.error);
    }
  }
  return { ...result, workItems: keyByRef, created: missing.length, ...(notClosed.length ? { warning: `Could not move ${notClosed.join(', ')} to Done; close them manually so they are treated as past work.` } : {}) };
}

async function requireCatalog() {
  const catalog = await loadCatalog();
  if (!catalog || !Object.keys(catalog.tables || {}).length) {
    const err = new Error('No schema has been imported yet. An admin can paste DDL or load the demo on the Data Context page in Jira (Apps → Data Context), or sync it from an MCP client with the sync-schema tool.');
    err.code = 'NO_CATALOG';
    throw err;
  }
  return catalog;
}

module.exports = { importSql, replacePreview, reviewSql, proposeMigration, getProposal, clearProposal, changeLabel, governanceViolations, loadDemo, requireCatalog };
