/**
 * Backend for the UI Kit frontends (global page + issue panel).
 */
const Resolver = require('@forge/resolver').default;
const { loadCatalog } = require('./store');
const { importSql, loadDemo } = require('./service');
const { listAssets, explainAsset, assessImpact, findAssetsInText, normaliseChange, mentionsAsset } = require('./analysis');
const { listProjects, getIssue, isJiraAdmin, runAs } = require('./atlassian');

const resolver = new Resolver();

const guard = (fn) => async (req) => {
  try {
    return await runAs(req.context?.accountId, () => fn(req));
  } catch (e) {
    console.error('[resolver] failed', e);
    return { error: e.message || String(e) };
  }
};

resolver.define('getSummary', guard(async () => {
  const catalog = await loadCatalog();
  return { catalog: catalog ? listAssets(catalog) : null, isAdmin: await isJiraAdmin() };
}));

resolver.define('importSql', guard(async ({ payload, context }) => importSql({ sql: payload.sql, mode: payload.mode, source: payload.source })));

resolver.define('listProjects', guard(async () => ({ projects: await listProjects() })));

resolver.define('loadDemo', guard(async ({ payload, context }) => loadDemo(payload.projectKey, context.accountId)));

resolver.define('explain', guard(async ({ payload }) => {
  const catalog = await loadCatalog();
  if (!catalog) return { error: 'Import a schema first.' };
  return explainAsset(catalog, payload.asset);
}));

resolver.define('impact', guard(async ({ payload }) => {
  const catalog = await loadCatalog();
  if (!catalog) return { error: 'Import a schema first.' };
  return assessImpact(catalog, payload.asset, payload.change);
}));

/**
 * Issue panel: find the assets this work item mentions and assess the change it describes.
 * The change type (drop / rename / type change / NOT NULL) is inferred from the summary.
 */
resolver.define('issueAssets', guard(async ({ context }) => {
  const catalog = await loadCatalog();
  if (!catalog) return { noCatalog: true };
  const key = context.extension?.issue?.key;
  const issue = await getIssue(key);
  const assets = findAssetsInText(catalog, issue.text).slice(0, 5);
  const inferred = normaliseChange(issue.summary);
  const isChange = ['drop', 'rename', 'type', 'not_null', 'add'].includes(inferred);
  // The change described in the summary applies to the assets named in the summary; assets
  // only mentioned in the description are shown as related context without a change type.
  const results = await Promise.all(assets.map((a) => {
    const primary = isChange && mentionsAsset(issue.summary || '', a);
    return assessImpact(catalog, a.id, primary ? issue.summary : '', { excludeKeys: [key] }).then((r) => ({ ...r, primary }));
  }));
  results.sort((x, y) => Number(!!y.primary) - Number(!!x.primary));
  const change = isChange ? issue.summary : '';
  return { issueKey: key, change: change ? inferred : null, results };
}));

exports.handler = resolver.getDefinitions();
