/**
 * Backend for the UI Kit frontends (global page + issue panel).
 */
const crypto = require('node:crypto');
const Resolver = require('@forge/resolver').default;
const { webTrigger } = require('@forge/api');
const { loadCatalog, getProposal, hashToken, setCiTokenHash, getCiTokenHash, getLastPush } = require('./store');
const { importSql, loadDemo, replacePreview, reviewSql, changeLabel } = require('./service');
const { listAssets, explainAsset, assessImpact, reviewMigration, findAssetsInText, normaliseChange, mentionsAsset } = require('./analysis');
const { listProjects, getIssue, isJiraAdmin, runAs } = require('./atlassian');

// Where external AI editors (Claude Code, Cursor) connect to this app's MCP tools.
const MCP_URL = 'https://mcp.atlassian.com/forge/ff05f046-38d0-45e9-a777-640f2c5bb1cc';
const CI_MODULE_KEY = 'ci-webtrigger';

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
  return { catalog: catalog ? listAssets(catalog) : null, isAdmin: await isJiraAdmin(), ciConfigured: !!(await getCiTokenHash()) };
}));

// An optional issueKey links statements that carry no Jira key of their own (e.g. the work item
// this pasted migration implements). Anything that is not a valid key is ignored.
resolver.define('importSql', guard(async ({ payload }) => {
  const key = String(payload.issueKey || '').trim().toUpperCase();
  const defaultIssueKeys = /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(key) ? [key] : undefined;
  return importSql({ sql: payload.sql, mode: payload.mode, source: payload.source, defaultIssueKeys });
}));

// Shows what replacing the catalog would remove, before the user confirms.
resolver.define('replacePreview', guard(async ({ payload }) => replacePreview(await loadCatalog(), payload.sql)));

// Lint plus impact for pasted SQL. With no catalog yet it still lints against an empty one.
resolver.define('review', guard(async ({ payload }) => reviewSql({ sql: payload.sql, issueKey: payload.issueKey })));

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
 * If a migration is attached to the work item, it is reviewed fresh for the viewer.
 */
resolver.define('issueAssets', guard(async ({ context }) => {
  const catalog = await loadCatalog();
  const key = context.extension?.issue?.key;
  // One cache for the whole request: the impact assessments and the review look up the same
  // Jira work items and Confluence pages, so each is fetched once.
  const workCache = new Map();
  const stored = key ? await getProposal(key) : null;
  const reviewOf = (p) => reviewMigration(catalog, p.sql, { issueKey: key, source: p.source || undefined, excludeKeys: [key], workCache });
  const proposalOf = async (p) => (p ? { sql: p.sql, source: p.source, via: p.via, at: p.at, review: await reviewOf(p) } : null);
  if (!catalog) return { noCatalog: true, issueKey: key, proposal: await proposalOf(stored) };

  const issue = await getIssue(key);
  const assets = findAssetsInText(catalog, issue.text).slice(0, 5);
  const inferred = normaliseChange(issue.summary);
  const isChange = ['drop', 'rename', 'type', 'not_null', 'add'].includes(inferred);
  // The change described in the summary applies to the assets named in the summary; assets
  // only mentioned in the description are shown as related context without a change type.
  const [results, proposal] = await Promise.all([
    Promise.all(assets.map((a) => {
      const primary = isChange && mentionsAsset(issue.summary || '', a);
      return assessImpact(catalog, a.id, primary ? issue.summary : '', { excludeKeys: [key], workCache }).then((r) => ({ ...r, primary }));
    })),
    proposalOf(stored),
  ]);
  results.sort((x, y) => Number(!!y.primary) - Number(!!x.primary));
  const change = isChange ? issue.summary : '';
  const kind = change ? inferred : null;
  return { issueKey: key, change: kind, changeLabel: changeLabel(kind), results, proposal };
}));

/* ------------------------------------------------------------------ */
/* CI connector settings (Jira administrators only)                    */
/* ------------------------------------------------------------------ */

const ADMIN_ONLY = { error: 'Only Jira administrators can manage the CI connector.' };

resolver.define('connectInfo', guard(async () => {
  if (!(await isJiraAdmin())) return ADMIN_ONLY;
  // The web trigger URL is per installation. If it cannot be created, show the rest anyway.
  const url = await webTrigger.getUrl(CI_MODULE_KEY).catch((e) => { console.warn('[ci] could not get the web trigger URL:', e.message); return null; });
  return { url, hasToken: !!(await getCiTokenHash()), mcpUrl: MCP_URL, lastPush: await getLastPush() };
}));

/** Create a new CI token. The plaintext is returned once; only its SHA-256 hash is stored. */
resolver.define('rotateToken', guard(async () => {
  if (!(await isJiraAdmin())) return ADMIN_ONLY;
  const token = `dctx_${crypto.randomBytes(32).toString('base64url')}`;
  await setCiTokenHash(hashToken(token));
  return { token };
}));

exports.handler = resolver.getDefinitions();
