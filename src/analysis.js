/**
 * Answers questions about data assets by combining two kinds of context:
 *  1. Structural context from the parsed schema (foreign keys, views, indexes, migration history).
 *  2. Work context from Jira and Confluence (who worked on it, why it changed, open work, incidents).
 */
const { searchIssues, searchPages } = require('./atlassian');

/** Column names too generic to search for on their own (we only search them table-qualified). */
const GENERIC_COLUMNS = new Set(['id', 'name', 'type', 'status', 'email', 'created_at', 'updated_at', 'deleted_at', 'created', 'updated', 'value', 'data', 'description', 'title', 'key', 'code', 'amount', 'date', 'state', 'version', 'uuid', 'reason', 'notes', 'comment', 'comments', 'currency', 'quantity']);

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ------------------------------------------------------------------ */
/* Asset resolution                                                    */
/* ------------------------------------------------------------------ */

/**
 * Resolve free text ("orders", "orders.customer_id", "public.orders.customer_id", "customer_id")
 * to an asset in the catalog. Returns { asset } or { candidates } or { error }.
 */
function resolveAsset(catalog, input) {
  const raw = String(input || '').trim().replace(/[`"'\[\]]/g, '').toLowerCase().replace(/^public\./, '');
  if (!raw) return { error: 'Give a table, view or column name, e.g. orders or orders.customer_id.' };
  if (catalog.tables[raw]) return { asset: { kind: 'table', table: raw, id: raw } };
  if (catalog.views[raw]) return { asset: { kind: 'view', table: raw, id: raw } };

  const dot = raw.lastIndexOf('.');
  if (dot > 0) {
    const t = raw.slice(0, dot);
    const c = raw.slice(dot + 1);
    const table = catalog.tables[t];
    if (table) {
      if (table.columns.some((col) => col.name === c)) return { asset: { kind: 'column', table: t, column: c, id: `${t}.${c}` } };
      const prev = table.columns.find((col) => (col.previousNames || []).includes(c));
      if (prev) return { asset: { kind: 'column', table: t, column: prev.name, id: `${t}.${prev.name}`, renamedFrom: c } };
      return { error: `Table ${t} has no column ${c}. Columns: ${table.columns.map((x) => x.name).join(', ')}` };
    }
  }
  // Bare column name: find every table that has it.
  const matches = Object.values(catalog.tables).filter((t) => t.columns.some((c) => c.name === raw)).map((t) => `${t.key}.${raw}`);
  if (matches.length === 1) {
    const [t, c] = [matches[0].slice(0, matches[0].lastIndexOf('.')), raw];
    return { asset: { kind: 'column', table: t, column: c, id: matches[0] } };
  }
  if (matches.length > 1) return { candidates: matches };
  // Renamed tables
  const renamed = Object.values(catalog.tables).find((t) => (t.previousNames || []).includes(raw));
  if (renamed) return { asset: { kind: 'table', table: renamed.key, id: renamed.key, renamedFrom: raw } };
  // Fuzzy: substring matches to help the agent recover.
  const fuzzy = [...Object.keys(catalog.tables), ...Object.keys(catalog.views)].filter((k) => k.includes(raw) || raw.includes(k)).slice(0, 8);
  return fuzzy.length ? { candidates: fuzzy } : { error: `No table, view or column called "${input}" in the imported schema.` };
}

/* ------------------------------------------------------------------ */
/* Text matching                                                       */
/* ------------------------------------------------------------------ */

/** Regexes that decide whether a piece of text really mentions an asset. */
/** Words that show a text is about the database rather than the business concept. */
const SCHEMA_WORDS = /\b(tables?|columns?|schema|sql|ddl|migrations?|database|db|index(es)?|foreign keys?|materiali[sz]ed views?|alter|backfill)\b/i;

/** Distinctive column names of a table (with an underscore and not generic), as one regex. */
function distinctiveColumns(catalog, tableKey) {
  const names = (catalog?.tables?.[tableKey]?.columns || []).map((c) => c.name).filter((n) => n.includes('_') && !GENERIC_COLUMNS.has(n));
  return names.length ? new RegExp(`(^|[^\\w])(${names.map(esc).join('|')})(?![\\w])`, 'i') : null;
}

/**
 * Matchers deciding whether a text really mentions an asset.
 * Table and view names that are ordinary words ("orders", "payments") appear in plenty of
 * tickets that are about the business, not the table ("Orders are getting duplicated"). For
 * those, the name only counts next to a schema signal: a qualified reference (orders.total),
 * one of the table's distinctive columns, or a word such as "table", "migration" or "SQL".
 */
function mentionMatchers(asset, catalog) {
  const name = asset.table.split('.').pop();
  const t = esc(name);
  if (asset.kind !== 'column') {
    const word = new RegExp(`(^|[^\\w])${t}(?![\\w])`, 'i');
    if (/[_.]/.test(name)) return [word];
    const qualifiedRef = new RegExp(`(^|[^\\w])${t}\\.[a-z_]`, 'i');
    const cols = distinctiveColumns(catalog, asset.table);
    return [{ test: (s) => qualifiedRef.test(s) || (word.test(s) && (SCHEMA_WORDS.test(s) || !!cols?.test(s))) }];
  }
  const c = esc(asset.column);
  const qualified = new RegExp(`(^|[^\\w])${t}\\.${c}(?![\\w])`, 'i');
  if (GENERIC_COLUMNS.has(asset.column)) return [qualified];
  // A distinctive column name counts when the table is also mentioned somewhere in the text.
  const bare = new RegExp(`(^|[^\\w.])${c}(?![\\w])`, 'i');
  const tableWord = new RegExp(`(^|[^\\w])${t}(?![\\w])`, 'i');
  return [qualified, { test: (s) => bare.test(s) && tableWord.test(s) }];
}

function mentions(text, asset, catalog) {
  return mentionMatchers(asset, catalog).some((m) => m.test(text));
}

/** A short excerpt of `text` around the first mention of the asset. */
function snippet(text, asset) {
  const needle = asset.kind === 'column' ? asset.column : asset.table.split('.').pop();
  const i = text.toLowerCase().indexOf(needle.toLowerCase());
  if (i < 0) return text.slice(0, 160).trim();
  return `${i > 60 ? '…' : ''}${text.slice(Math.max(0, i - 60), i + 120).replace(/\s+/g, ' ').trim()}…`;
}

/** JQL that over-fetches candidate issues; `mentions()` then filters precisely. */
function jqlFor(asset, catalog) {
  const q = (s) => `"${String(s).replace(/["\\]/g, '')}"`;
  const tableName = asset.table.split('.').pop();
  const clauses = [];
  if (asset.kind === 'column') {
    clauses.push(`text ~ ${q(`${tableName}.${asset.column}`)}`);
    if (!GENERIC_COLUMNS.has(asset.column)) clauses.push(`text ~ ${q(asset.column)}`);
  } else if (/[_.]/.test(tableName)) {
    clauses.push(`text ~ ${q(tableName)}`);
  } else {
    // Ordinary words: ask Jira for the name together with a schema word, plus the table's
    // distinctive columns, so business tickets do not crowd the real ones out of the results.
    clauses.push(`text ~ ${q(`${tableName} AND (table OR tables OR column OR schema OR migration OR sql OR database OR index)`)}`);
    const cols = (catalog?.tables?.[asset.table]?.columns || []).map((c) => c.name).filter((n) => n.includes('_') && !GENERIC_COLUMNS.has(n)).slice(0, 6);
    cols.forEach((c) => clauses.push(`text ~ ${q(c)}`));
  }
  return `(${clauses.join(' OR ')}) ORDER BY updated DESC`;
}

/** Find every catalog asset mentioned in a piece of text (used for the issue panel). */
function findAssetsInText(catalog, text) {
  const found = [];
  const seenTables = new Set();
  for (const t of Object.values(catalog.tables)) {
    const tableAsset = { kind: 'table', table: t.key, id: t.key };
    const cols = t.columns.map((c) => ({ kind: 'column', table: t.key, column: c.name, id: `${t.key}.${c.name}` }));
    // If the text names columns of this table explicitly (table.column), trust only those;
    // otherwise fall back to distinctive bare column names next to the table name.
    const qualified = cols.filter((a) => mentionMatchers(a)[0].test(text));
    const hits = qualified.length ? qualified : cols.filter((a) => mentions(text, a, catalog));
    hits.forEach((a) => found.push(a));
    const columnHit = hits.length > 0;
    if (!columnHit && mentions(text, tableAsset, catalog)) found.push(tableAsset);
    if (columnHit) seenTables.add(t.key);
  }
  for (const v of Object.values(catalog.views)) {
    const a = { kind: 'view', table: v.key, id: v.key };
    if (mentions(text, a, catalog)) found.push(a);
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Structural context                                                  */
/* ------------------------------------------------------------------ */

function definitionOf(catalog, asset) {
  if (asset.kind === 'view') {
    const v = catalog.views[asset.table];
    return { kind: v.materialized ? 'materialized view' : 'view', name: v.key, dependsOn: v.dependsOn, owner: v.owner || null };
  }
  const t = catalog.tables[asset.table];
  if (asset.kind === 'table') {
    return {
      kind: 'table', name: t.key, comment: t.comment, owner: t.owner, primaryKey: t.primaryKey,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, default: c.default, comment: c.comment })),
      foreignKeys: t.foreignKeys.map((f) => ({ columns: f.columns, references: `${f.refTable}(${f.refColumns.join(', ')})`, onDelete: f.onDelete })),
      indexes: t.indexes, previousNames: t.previousNames || [],
    };
  }
  const c = t.columns.find((x) => x.name === asset.column);
  return {
    kind: 'column', name: asset.id, type: c.type, nullable: c.nullable, default: c.default, comment: c.comment,
    primaryKey: t.primaryKey.includes(c.name), previousNames: c.previousNames || [], tableOwner: t.owner,
  };
}

/** Everything in the schema that depends on, or is depended on by, the asset. */
function dependenciesOf(catalog, asset) {
  const inbound = [];
  const outbound = [];
  const views = [];
  const indexes = [];
  const tName = asset.table;

  for (const other of Object.values(catalog.tables)) {
    for (const fk of other.foreignKeys) {
      if (fk.refTable !== tName) continue;
      const target = fk.refColumns.length ? fk.refColumns : catalog.tables[tName]?.primaryKey || [];
      if (asset.kind === 'column' && !target.includes(asset.column)) continue;
      inbound.push({ table: other.key, columns: fk.columns, onDelete: fk.onDelete, owner: other.owner || null });
    }
  }
  if (asset.kind !== 'view' && catalog.tables[tName]) {
    const t = catalog.tables[tName];
    for (const fk of t.foreignKeys) {
      if (asset.kind === 'column' && !fk.columns.includes(asset.column)) continue;
      outbound.push({ columns: fk.columns, references: fk.refTable, refColumns: fk.refColumns });
    }
    for (const ix of t.indexes) if (asset.kind !== 'column' || ix.columns.includes(asset.column)) indexes.push(ix);
  }
  for (const v of Object.values(catalog.views)) {
    if (v.key === tName || !v.dependsOn.includes(tName)) continue;
    if (asset.kind === 'column') {
      // Column-level check: the view's SQL must mention the column (or select *).
      const usesCol = new RegExp(`(^|[^\\w])${esc(asset.column)}(?![\\w])`, 'i').test(v.sql || '') || /\*\s*(,|FROM)/i.test(v.sql || '');
      if (!usesCol) continue;
    }
    views.push({ view: v.key, materialized: v.materialized, owner: v.owner || null });
  }
  // Views that depend on a view being changed.
  if (asset.kind === 'view') {
    for (const v of Object.values(catalog.views)) if (v.dependsOn.includes(tName)) views.push({ view: v.key, materialized: v.materialized, owner: v.owner || null });
  }
  return { referencedBy: inbound, references: outbound, views, indexes };
}

function historyOf(catalog, asset) {
  return (catalog.history || [])
    .filter((h) => {
      if (asset.kind === 'column') {
        if (h.table !== asset.table) return false;
        return h.column === asset.column || h.kind === 'create_table' || (h.previousName && h.previousName === asset.renamedFrom);
      }
      return h.table === asset.table || (h.previousName && h.previousName === asset.table);
    })
    .map((h) => ({ seq: h.seq, file: h.file, change: h.detail, kind: h.kind, issueKeys: h.issueKeys || [], note: h.note || null, author: h.author || null }));
}

/* ------------------------------------------------------------------ */
/* Work context (Jira + Confluence)                                    */
/* ------------------------------------------------------------------ */

const LIST_MAX = 10;
/** "A-1, A-2, A-3 and 4 more" */
const keyList = (items, max = 5) => `${items.slice(0, max).map((i) => i.key).join(', ')}${items.length > max ? ` and ${items.length - max} more` : ''}`;

const slimIssue = (i) => ({ key: i.key, summary: i.summary, type: i.type, status: i.status, assignee: i.assignee?.name || null, url: i.url });

/**
 * Pull Jira work items and Confluence pages related to the asset.
 * Work items come from two sources: keys recorded in migration history ("changed by"),
 * and a text search for mentions of the asset.
 */
async function workContext(catalog, asset, history) {
  const historyKeys = [...new Set(history.flatMap((h) => h.issueKeys))];
  const notes = [];
  let viaApp = false;

  const byKey = new Map();
  const searches = [];
  if (historyKeys.length) {
    searches.push(searchIssues(`key in (${historyKeys.join(',')})`, 50).then((r) => { viaApp ||= r.viaApp; r.issues.forEach((i) => byKey.set(i.key, { ...i, via: 'migration' })); })
      .catch((e) => notes.push(`Could not load issues from migration history: ${e.message.slice(0, 120)}`)));
  }
  searches.push(searchIssues(jqlFor(asset, catalog), 50).then((r) => {
    viaApp ||= r.viaApp;
    for (const i of r.issues) {
      if (!mentions(i.text, asset, catalog)) continue;
      const existing = byKey.get(i.key);
      byKey.set(i.key, { ...i, via: existing ? 'migration+mention' : 'mention', excerpt: snippet(i.text, asset) });
    }
  }).catch((e) => notes.push(`Jira search failed: ${e.message.slice(0, 120)}`)));

  const term = asset.kind === 'column' ? `${asset.table.split('.').pop()}.${asset.column}` : asset.table.split('.').pop();
  let pages = null;
  searches.push(searchPages(`type = page AND text ~ "${term.replace(/"/g, '')}" ORDER BY lastmodified DESC`, 15).then((p) => {
    // Confluence search stems words ("refunds" matches "refund", "money", ...). Keep a page only
    // when its title or excerpt names the asset exactly, and, for names that are plain English
    // words, also says something schema-like (a column of the table, "table", "column", SQL...).
    const exact = new RegExp(`(^|[^\\w])${esc(term)}(?![\\w])`, 'i');
    const plainWord = !/[_.]/.test(term);
    const t = catalog.tables[asset.table];
    const schemaWords = new RegExp(`\\b(table|column|schema|view|sql|migration|database|${(t?.columns || []).map((c) => esc(c.name)).filter((c) => c.includes('_')).join('|') || 'x_never_x'})\\b`, 'i');
    pages = p === null ? null : p.filter((pg) => {
      const hay = `${pg.title}\n${pg.excerpt}`;
      return exact.test(hay) && (!plainWord || schemaWords.test(hay));
    }).slice(0, 6);
  }));
  await Promise.all(searches);

  // Work items linked from migrations first, then the most recently updated mentions.
  const issues = [...byKey.values()].sort((a, b) => (b.via.startsWith('migration') ? 1 : 0) - (a.via.startsWith('migration') ? 1 : 0));
  const openWork = issues.filter((i) => i.isOpen && !i.isIncident);
  const incidents = issues.filter((i) => i.isIncident);
  const pastWork = issues.filter((i) => !i.isOpen && !i.isIncident);
  const changedBy = issues.filter((i) => i.via.startsWith('migration'));

  if (viaApp) notes.push('Some results were read with the app identity because the user has not granted consent yet.');
  if (pages === null) notes.push('Confluence context unavailable (install the app in Confluence to include pages).');

  return { issues, openWork, incidents, pastWork, changedBy, pages: pages || [], notes };
}

/** Decide who owns an asset: declared owners first, then the people who did the work. */
function ownersOf(catalog, asset, work) {
  const declared = [];
  const t = catalog.tables[asset.table];
  if (t?.owner) declared.push(t.owner);
  const v = catalog.views[asset.table];
  if (v?.owner) declared.push(v.owner);

  const counts = new Map();
  const bump = (p, w) => { if (!p) return; const e = counts.get(p.accountId) || { name: p.name, accountId: p.accountId, score: 0 }; e.score += w; counts.set(p.accountId, e); };
  for (const i of work.issues) {
    const w = i.via.startsWith('migration') ? 3 : 1;
    bump(i.assignee, w);
    bump(i.reporter, w * 0.5);
  }
  const people = [...counts.values()].sort((a, b) => b.score - a.score).slice(0, 3).map((p) => ({ name: p.name, accountId: p.accountId }));
  return { team: declared[0] || null, people };
}

/* ------------------------------------------------------------------ */
/* Public operations                                                   */
/* ------------------------------------------------------------------ */

async function explainAsset(catalog, input) {
  const r = resolveAsset(catalog, input);
  if (!r.asset) return r;
  const asset = r.asset;
  const history = historyOf(catalog, asset);
  const work = await workContext(catalog, asset, history);
  const issueByKey = new Map(work.issues.map((i) => [i.key, i]));
  return {
    asset: asset.id,
    ...(asset.renamedFrom ? { note: `"${asset.renamedFrom}" was renamed to ${asset.id}.` } : {}),
    definition: definitionOf(catalog, asset),
    owners: ownersOf(catalog, asset, work),
    whyItChanged: history.map((h) => ({
      change: h.change,
      migration: h.file,
      reason: h.note,
      workItems: h.issueKeys.map((k) => (issueByKey.has(k) ? slimIssue(issueByKey.get(k)) : { key: k })),
    })),
    dependencies: dependenciesOf(catalog, asset),
    openWork: work.openWork.slice(0, LIST_MAX).map(slimIssue),
    incidents: work.incidents.slice(0, LIST_MAX).map(slimIssue),
    otherMentions: work.pastWork.filter((i) => i.via === 'mention').slice(0, LIST_MAX).map(slimIssue),
    docs: work.pages,
    notes: work.notes,
  };
}

function normaliseChange(change) {
  const c = String(change || '').toLowerCase();
  if (/drop|remove|delete/.test(c)) return 'drop';
  if (/rename/.test(c)) return 'rename';
  if (/not\s*null|required|mandatory/.test(c)) return 'not_null';
  if (/type|bigint|int|varchar|text|numeric|decimal|precision|length|size|widen|narrow/.test(c)) return 'type';
  if (/add|new/.test(c)) return 'add';
  return c ? 'other' : 'modify';
}

const CHANGE_LABEL = { drop: 'drop', rename: 'rename', not_null: 'make NOT NULL', type: 'change the type of', add: 'add to', other: 'change', modify: 'change' };

async function assessImpact(catalog, input, change, opts = {}) {
  const r = resolveAsset(catalog, input);
  if (!r.asset) return r;
  const asset = r.asset;
  let kind = normaliseChange(change);
  // Type / NOT NULL changes only make sense for columns.
  if (asset.kind !== 'column' && (kind === 'type' || kind === 'not_null')) kind = 'modify';
  const deps = dependenciesOf(catalog, asset);
  const history = historyOf(catalog, asset);
  const work = await workContext(catalog, asset, history);
  // The work item that describes this very change is not a conflict with itself.
  const exclude = new Set(opts.excludeKeys || []);
  if (exclude.size) {
    for (const k of ['issues', 'openWork', 'incidents', 'pastWork', 'changedBy']) work[k] = work[k].filter((i) => !exclude.has(i.key));
  }
  const owners = ownersOf(catalog, asset, work);
  const def = definitionOf(catalog, asset);

  // Risk scoring: transparent, additive, explained line by line.
  let score = 0;
  const reasons = [];
  const destructive = kind === 'drop' || kind === 'rename';
  if (deps.referencedBy.length) {
    const w = destructive ? 3 : kind === 'type' ? 2 : 1;
    score += w * deps.referencedBy.length;
    reasons.push(`${deps.referencedBy.length} foreign key(s) point at it: ${deps.referencedBy.map((d) => `${d.table}(${d.columns.join(', ')})`).join(', ')}`);
  }
  if (deps.views.length) {
    const w = destructive || kind === 'type' ? 3 : 1;
    score += w * deps.views.length;
    reasons.push(`${deps.views.length} view(s) read it: ${deps.views.map((v) => v.view).join(', ')}${deps.views.some((v) => v.materialized) ? ' (materialized views must be refreshed or rebuilt)' : ''}`);
  }
  if (def.primaryKey === true && kind !== 'add') { score += 3; reasons.push('It is (part of) the primary key.'); }
  if (kind === 'drop') { score += 1; reasons.push('Dropping is irreversible: the data is gone unless you keep a backup or keep the column for a release.'); }
  if (destructive && deps.references.length) { score += 1; reasons.push(`It holds foreign key(s) to ${deps.references.map((d) => d.references).join(', ')}.`); }
  if (kind === 'not_null' && def.nullable) { score += 2; reasons.push('Existing rows may contain NULLs; the migration fails or needs a backfill.'); }
  if (work.incidents.length) {
    score += 2 * Math.min(work.incidents.length, 2);
    reasons.push(`${work.incidents.length} past incident(s) involved it: ${keyList(work.incidents)}`);
  }
  if (work.openWork.length) {
    score += Math.min(work.openWork.length, 3);
    reasons.push(`${work.openWork.length} open work item(s) touch it and may conflict: ${keyList(work.openWork)}`);
  }
  if (deps.indexes.length && (destructive || kind === 'type')) { score += 1; reasons.push(`${deps.indexes.length} index(es) include it and will be rebuilt or dropped.`); }
  const level = score >= 7 ? 'HIGH' : score >= 3 ? 'MEDIUM' : 'LOW';

  const steps = [];
  if (kind === 'rename') steps.push('Use expand/contract: add the new name, dual-write, backfill, switch readers, then drop the old name in a later release.');
  if (kind === 'drop') steps.push('Confirm nothing still reads it (views, reports, services) and remove readers first; drop in a separate, later migration.');
  if (kind === 'type') steps.push('Check every reader handles the new type; for large tables prefer add-new-column + backfill over an in-place ALTER that rewrites the table.');
  if (kind === 'not_null') steps.push('Backfill NULLs first, add the constraint as NOT VALID (Postgres) and validate separately to avoid a long lock.');
  if (deps.views.some((v) => v.materialized)) steps.push(`Plan a refresh of ${deps.views.filter((v) => v.materialized).map((v) => v.view).join(', ')} after deploying.`);
  if (deps.referencedBy.length && destructive) steps.push(`Update or drop the foreign keys in ${[...new Set(deps.referencedBy.map((d) => d.table))].join(', ')} first.`);
  if (work.openWork.length) steps.push(`Coordinate with the assignees of ${keyList(work.openWork, 3)} before merging.`);
  if (work.incidents.length) steps.push(`Re-read ${keyList(work.incidents, 3)} – this asset has caused incidents before.`);
  const notify = [owners.team, ...owners.people.map((p) => p.name), ...deps.referencedBy.map((d) => d.owner), ...deps.views.map((v) => v.owner)].filter(Boolean);

  return {
    asset: asset.id,
    change: !change || kind === 'modify' ? `Context for any change to ${asset.id}` : `${CHANGE_LABEL[kind]} ${asset.id} (${change})`,
    risk: { level, score, reasons: reasons.length ? reasons : ['No dependents, open work or incidents found.'] },
    dependencies: deps,
    openWork: work.openWork.slice(0, LIST_MAX).map(slimIssue),
    incidents: work.incidents.slice(0, LIST_MAX).map(slimIssue),
    ...(work.openWork.length > LIST_MAX || work.incidents.length > LIST_MAX ? { totals: { openWork: work.openWork.length, incidents: work.incidents.length } } : {}),
    owners,
    notify: [...new Set(notify)],
    recommendedSteps: steps,
    docs: work.pages,
    notes: work.notes,
  };
}

function listAssets(catalog, filter) {
  const f = String(filter || '').toLowerCase().trim();
  const match = (s) => !f || s.toLowerCase().includes(f);
  const tables = Object.values(catalog.tables)
    .filter((t) => match(t.key) || t.columns.some((c) => match(c.name)) || match(t.owner || ''))
    .map((t) => ({ table: t.key, owner: t.owner, columns: t.columns.map((c) => c.name), referencedBy: dependenciesOf(catalog, { kind: 'table', table: t.key }).referencedBy.map((d) => d.table) }));
  const views = Object.values(catalog.views).filter((v) => match(v.key) || v.dependsOn.some(match)).map((v) => ({ view: v.key, materialized: v.materialized, dependsOn: v.dependsOn, owner: v.owner }));
  return { tables, views, totalTables: Object.keys(catalog.tables).length, totalViews: Object.keys(catalog.views).length, sources: catalog.sources || [], updatedAt: catalog.updatedAt };
}

/** Quick, Jira-free summary of an asset for list views (issue panel). */
function quickSummary(catalog, asset) {
  const deps = dependenciesOf(catalog, asset);
  const t = catalog.tables[asset.table] || catalog.views[asset.table];
  return {
    id: asset.id, kind: asset.kind, owner: t?.owner || null,
    referencedBy: deps.referencedBy.map((d) => d.table),
    views: deps.views.map((v) => v.view),
    changes: historyOf(catalog, asset).length,
  };
}

module.exports = { mentionsAsset: mentions, resolveAsset, explainAsset, assessImpact, listAssets, findAssetsInText, quickSummary, dependenciesOf, mentions, jqlFor, normaliseChange };
