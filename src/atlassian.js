/**
 * Thin wrappers around the Jira and Confluence REST APIs.
 *
 * Requests run as the calling user (asUser) so people only ever see work items and pages
 * they already have permission to see. If the user has not granted the app consent yet
 * (a known situation for calls arriving through the external MCP server), *reads* fall back
 * to the app identity, and every Jira work item read that way is then checked against the
 * calling user's own Browse permission before it is returned (see onlyVisible). Writes
 * never fall back. Confluence pages read with the app identity are dropped.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const api = require('@forge/api');
const { route } = require('@forge/api');

/** Who the current invocation acts for (set once at each entry point with runAs). */
const actor = new AsyncLocalStorage();
const runAs = (accountId, fn) => actor.run({ accountId: accountId || null }, fn);
const actorId = () => actor.getStore()?.accountId || null;

async function call(product, path, init, { readFallback = false } = {}) {
  const doReq = (who) => (product === 'jira' ? who.requestJira(path, init) : who.requestConfluence(path, init));
  let res = await doReq(api.asUser()).catch((e) => ({ ok: false, status: 0, error: e }));
  let viaApp = false;
  if (readFallback && !res.ok && (res.status === 401 || res.status === 0)) {
    res = await doReq(api.asApp()).catch((e) => ({ ok: false, status: 0, error: e }));
    viaApp = true;
  }
  if (!res.ok) {
    const text = res.text ? await res.text().catch(() => '') : String(res.error || '');
    const err = new Error(`${product} ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const body = res.status === 204 ? null : await res.json();
  return { body, viaApp };
}

/* ------------------------------------------------------------------ */
/* Atlassian Document Format helpers                                   */
/* ------------------------------------------------------------------ */

/** Flatten an ADF document (or plain string) into plain text. */
function adfToText(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.type === 'text') return node.text || '';
  if (node.type === 'hardBreak') return '\n';
  const inner = (node.content || []).map(adfToText).join(node.type === 'doc' ? '\n' : '');
  return ['paragraph', 'heading', 'listItem', 'codeBlock', 'blockquote'].includes(node.type) ? `${inner}\n` : inner;
}

/** Build a simple ADF document; text inside `backticks` becomes inline code. */
function textToAdf(text) {
  const content = [];
  String(text).split(/(`[^`]+`)/).forEach((part) => {
    if (!part) return;
    if (part.startsWith('`') && part.endsWith('`')) content.push({ type: 'text', text: part.slice(1, -1), marks: [{ type: 'code' }] });
    else content.push({ type: 'text', text: part });
  });
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content }] };
}

/* ------------------------------------------------------------------ */
/* Jira                                                                */
/* ------------------------------------------------------------------ */

const ISSUE_FIELDS = ['summary', 'description', 'status', 'issuetype', 'assignee', 'reporter', 'updated', 'created', 'labels', 'priority', 'resolutiondate'];

/** People only: bot / app accounts (e.g. automation users) are never treated as owners. */
const BOT_NAME = /(^|[\s\-_\[(])(bot|automation|integration|service[\s\-_]?account|system)($|[\s\-_\])])/i;
function person(u) {
  if (!u || (u.accountType && u.accountType !== 'atlassian')) return null;
  if (BOT_NAME.test(u.displayName || '')) return null;
  return { accountId: u.accountId, name: u.displayName };
}

function simplifyIssue(raw, siteUrl) {
  const f = raw.fields || {};
  const type = f.issuetype?.name || '';
  const labels = f.labels || [];
  const text = `${f.summary || ''}\n${adfToText(f.description)}`;
  return {
    id: raw.id,
    key: raw.key,
    summary: f.summary,
    type,
    status: f.status?.name,
    statusCategory: f.status?.statusCategory?.key, // new | indeterminate | done
    isOpen: f.status?.statusCategory?.key !== 'done',
    isIncident: /incident|bug|problem|outage/i.test(type) || labels.some((l) => /incident|outage|postmortem|sev/i.test(l)) || /^\s*incident\b/i.test(f.summary || ''),
    assignee: person(f.assignee),
    reporter: person(f.reporter),
    updated: f.updated,
    labels,
    url: siteUrl ? `${siteUrl}/browse/${raw.key}` : undefined,
    text,
  };
}

/**
 * Keep only the work items the calling user may browse. Used for results read with the app
 * identity. Fails closed: with no known user, or if the check itself fails, nothing is returned.
 */
async function onlyVisible(rawIssues) {
  const accountId = actorId();
  if (!rawIssues.length || !accountId) return [];
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/permissions/check`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId, projectPermissions: [{ permissions: ['BROWSE_PROJECTS'], issues: rawIssues.map((i) => Number(i.id)) }] }),
    });
    if (!res.ok) throw new Error(`permission check ${res.status}`);
    const body = await res.json();
    const allowed = new Set((body.projectPermissions || []).flatMap((p) => p.issues || []).map(String));
    return rawIssues.filter((i) => allowed.has(String(i.id)));
  } catch (e) {
    console.warn('[jira] permission check failed, hiding app-identity results:', e.message);
    return [];
  }
}

/** Run a JQL search and return simplified issues (with flattened text for matching). */
async function searchIssues(jql, max = 50) {
  const { body, viaApp } = await call('jira', route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jql, maxResults: max, fields: ISSUE_FIELDS }),
  }, { readFallback: true });
  const raw = viaApp ? await onlyVisible(body.issues || []) : body.issues || [];
  const siteUrl = await getSiteUrl();
  return { issues: raw.map((i) => simplifyIssue(i, siteUrl)), viaApp };
}

async function getIssue(key) {
  const { body, viaApp } = await call('jira', route`/rest/api/3/issue/${key}?fields=${ISSUE_FIELDS.join(',')},comment`, { headers: { Accept: 'application/json' } }, { readFallback: true });
  if (viaApp && !(await onlyVisible([body])).length) {
    const err = new Error(`Work item ${key} was not found or you do not have permission to see it.`);
    err.status = 404;
    throw err;
  }
  const siteUrl = await getSiteUrl();
  const issue = simplifyIssue(body, siteUrl);
  const comments = (body.fields?.comment?.comments || []).map((c) => adfToText(c.body)).join('\n');
  issue.text = `${issue.text}\n${comments}`;
  return issue;
}

let cachedSiteUrl;
async function getSiteUrl() {
  if (cachedSiteUrl !== undefined) return cachedSiteUrl;
  try {
    const { body } = await call('jira', route`/rest/api/3/serverInfo`, { headers: { Accept: 'application/json' } }, { readFallback: true });
    cachedSiteUrl = body.baseUrl || null;
  } catch (e) {
    cachedSiteUrl = null;
  }
  return cachedSiteUrl;
}

/**
 * True when the calling user is a Jira administrator (used to guard full schema replaces).
 * Without user consent, the app asks Jira about the calling user by account ID instead; it
 * never uses the app's own permissions for this.
 */
async function isJiraAdmin() {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?permissions=ADMINISTER`, { headers: { Accept: 'application/json' } });
    if (res.ok) return !!(await res.json()).permissions?.ADMINISTER?.havePermission;
    if (res.status !== 401 || !actorId()) return false;
  } catch (e) {
    if (!actorId()) return false;
  }
  try {
    const res = await api.asApp().requestJira(route`/rest/api/3/permissions/check`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: actorId(), globalPermissions: ['ADMINISTER'] }),
    });
    return res.ok && ((await res.json()).globalPermissions || []).includes('ADMINISTER');
  } catch (e) {
    return false;
  }
}

/**
 * True when the calling user can open this work item. Used before attaching something to it.
 * Unlike the read helpers above this NEVER falls back to the app identity: if the user's own
 * request is refused (401 no consent, 403, 404) or fails, the answer is "no".
 */
async function canUserSeeIssue(key) {
  if (!/^[A-Za-z][A-Za-z0-9]+-\d+$/.test(String(key || ''))) return false;
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${String(key).toUpperCase()}?fields=summary`, { headers: { Accept: 'application/json' } });
    return !!res.ok;
  } catch (e) {
    return false;
  }
}

async function listProjects() {
  const { body } = await call('jira', route`/rest/api/3/project/search?maxResults=50&orderBy=name`, { headers: { Accept: 'application/json' } });
  // Product Discovery projects hold ideas, which do not show app panels: leave them out.
  return (body.values || [])
    .filter((p) => p.projectTypeKey !== 'product_discovery')
    .map((p) => ({ key: p.key, name: p.name, id: p.id, type: p.projectTypeKey }))
    // Software projects first: they have Story / Task / Bug types, ideal for the demo.
    .sort((a, b) => (a.type === 'software' ? 0 : 1) - (b.type === 'software' ? 0 : 1) || a.name.localeCompare(b.name));
}

/** Pick issue type ids for story / task / bug in a project, falling back to whatever exists. */
async function getIssueTypes(projectKey) {
  const { body } = await call('jira', route`/rest/api/3/project/${projectKey}`, { headers: { Accept: 'application/json' } });
  const types = (body.issueTypes || []).filter((t) => !t.subtask);
  const find = (re) => types.find((t) => re.test(t.name));
  const fallback = find(/task/i) || types[0];
  return {
    story: (find(/story/i) || fallback)?.id,
    task: (find(/^task$/i) || fallback)?.id,
    bug: (find(/bug|incident/i) || fallback)?.id,
  };
}

async function createIssues(projectKey, issues) {
  const types = await getIssueTypes(projectKey);
  const { body } = await call('jira', route`/rest/api/3/issue/bulk`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      issueUpdates: issues.map((i) => ({
        fields: {
          project: { key: projectKey },
          issuetype: { id: types[i.type] || types.task },
          summary: i.summary,
          description: textToAdf(i.body),
          labels: i.labels || [],
        },
      })),
    }),
  });
  if (body.errors?.length) console.warn('[jira] bulk create errors', JSON.stringify(body.errors).slice(0, 500));
  return (body.issues || []).map((i) => i.key);
}

/**
 * Move a work item to a "done" status, following up to three transitions for workflows that
 * do not allow jumping straight to done. Returns true when the item ends up done.
 */
async function transitionToDone(key) {
  for (let hop = 0; hop < 3; hop++) {
    const { body } = await call('jira', route`/rest/api/3/issue/${key}/transitions`, { headers: { Accept: 'application/json' } });
    const transitions = body.transitions || [];
    const done = transitions.find((t) => t.to?.statusCategory?.key === 'done');
    const next = done || transitions.find((t) => t.to?.statusCategory?.key === 'indeterminate');
    if (!next) return false;
    await call('jira', route`/rest/api/3/issue/${key}/transitions`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ transition: { id: next.id } }),
    });
    if (done) return true;
  }
  return false;
}

async function assignIssue(key, accountId) {
  await call('jira', route`/rest/api/3/issue/${key}/assignee`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ accountId }),
  });
}

/* ------------------------------------------------------------------ */
/* Confluence (optional: only works when the app is also installed in Confluence) */
/* ------------------------------------------------------------------ */

async function searchPages(cql, limit = 10) {
  try {
    // No app-identity fallback here: Confluence page permissions cannot be checked per user
    // with this app's scopes, so without user consent there is simply no Confluence context.
    const { body } = await call('confluence', route`/wiki/rest/api/search?cql=${cql}&limit=${limit}&excerpt=highlight`, { headers: { Accept: 'application/json' } });
    const base = body._links?.base || '';
    return (body.results || [])
      .filter((r) => r.content)
      .map((r) => ({
        id: r.content.id,
        title: r.content.title || r.title,
        type: r.content.type,
        url: base + (r.url || r.content._links?.webui || ''),
        excerpt: String(r.excerpt || '').replace(/@@@(end)?hl@@@/g, '').slice(0, 300),
        lastModified: r.lastModified,
      }));
  } catch (e) {
    // Not installed in Confluence, or no permission: Confluence context is simply absent.
    console.log('[confluence] search unavailable:', e.message.slice(0, 120));
    return null;
  }
}

module.exports = { runAs, isJiraAdmin, canUserSeeIssue, transitionToDone, assignIssue, searchIssues, getIssue, listProjects, createIssues, searchPages, adfToText, textToAdf, getSiteUrl };
