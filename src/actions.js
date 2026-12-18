/**
 * Rovo actions. Each one is exposed twice from the manifest:
 *  - to the "Data Steward" Rovo agent inside Jira/Confluence, and
 *  - to external AI clients (Claude Code, Cursor, ...) through the rovo:mcp module.
 *
 * Rovo passes the action's inputs as top-level keys of `payload`; when the agent runs on a
 * Jira work item, `payload.context.jira.issueKey` identifies it.
 * Return values are JSON the agent reads and summarises.
 */
const { importSql, requireCatalog } = require('./service');
const { explainAsset, assessImpact, listAssets, findAssetsInText, quickSummary } = require('./analysis');
const { getIssue, runAs } = require('./atlassian');

/** Wrap a handler so failures come back as a readable message instead of a crash. */
const safe = (name, fn) => async (payload, context) => {
  try {
    const started = Date.now();
    // The calling user: context.principal for actions; older runtimes put it on payload.context.
    const accountId = context?.principal?.accountId || payload?.context?.accountId || null;
    const result = await runAs(accountId, () => fn(payload || {}, context || {}));
    console.log(`[action:${name}] ok in ${Date.now() - started} ms`);
    return result;
  } catch (e) {
    console.error(`[action:${name}] failed`, e);
    return { error: e.message || String(e) };
  }
};

exports.syncSchema = safe('sync-schema', async (p, ctx) => importSql({ sql: p.sql, mode: p.mode, source: p.source }));

exports.listDataAssets = safe('list-data-assets', async (p) => listAssets(await requireCatalog(), p.filter));

exports.explainDataAsset = safe('explain-data-asset', async (p) => explainAsset(await requireCatalog(), p.asset));

exports.assessChangeImpact = safe('assess-change-impact', async (p) => assessImpact(await requireCatalog(), p.asset, p.change));

exports.findAssetsInIssue = safe('find-assets-in-issue', async (p) => {
  const key = String(p.issueKey || p.context?.jira?.issueKey || '').trim().toUpperCase();
  if (!key) return { error: 'Give a Jira work item key, e.g. KAN-12.' };
  const catalog = await requireCatalog();
  const issue = await getIssue(key);
  const assets = findAssetsInText(catalog, issue.text);
  return {
    issue: { key: issue.key, summary: issue.summary, status: issue.status, url: issue.url },
    assets: assets.map((a) => quickSummary(catalog, a)),
    hint: assets.length ? 'Call assess-change-impact for any asset to get the risk, owners and open work.' : 'This work item does not mention any table, view or column from the imported schema.',
  };
});
