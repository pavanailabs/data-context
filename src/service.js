/**
 * Use-cases shared by the Rovo/MCP actions and the UI resolvers.
 */
const { parseSql } = require('./schema/parser');
const { DEMO_ISSUES, renderMigrations } = require('./schema/sample');
const { saveCatalog, loadCatalog } = require('./store');
const { searchIssues, getIssue, createIssues, isJiraAdmin, transitionToDone, assignIssue } = require('./atlassian');

const MAX_SQL = 4 * 1024 * 1024; // actions accept up to 5 MB; keep headroom

/**
 * Import SQL into the catalog.
 * mode "replace": the SQL describes the whole schema (dump, or all migrations in order).
 * mode "append":  the SQL is new migrations applied on top of what is already imported.
 */
async function importSql({ sql, mode, source, trusted }) {
  const text = String(sql || '');
  if (!text.trim()) return { error: 'No SQL was provided.' };
  if (text.length > MAX_SQL) return { error: `SQL is too large (${Math.round(text.length / 1024)} KiB); split it into several syncs with mode "append".` };
  const m = String(mode || 'replace').toLowerCase().startsWith('a') ? 'append' : 'replace';

  // Policy: anyone signed in can append migrations; replacing the whole catalog needs a Jira
  // admin, unless nothing has been imported yet (first-time setup).
  const current = await loadCatalog();
  if (m === 'replace' && current && !trusted && !(await isJiraAdmin())) {
    return { error: 'Only Jira administrators can replace the whole schema. Use mode "append" to add new migrations.' };
  }
  const existing = m === 'append' ? current : null;
  const before = existing ? (existing.history || []).length : 0;
  const catalog = parseSql(text, existing, { source: source || null });
  catalog.updatedAt = new Date().toISOString();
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

module.exports = { importSql, loadDemo, requireCatalog };
