/**
 * Answers questions about data assets by combining two kinds of context:
 *  1. Structural context from the parsed schema (foreign keys, views, indexes, migration history).
 *  2. Work context from Jira and Confluence (who worked on it, why it changed, open work, incidents).
 */
const { searchIssues, searchPages } = require('./atlassian');
const { parseSql, emptyCatalog, viewReadsColumn, normType } = require('./schema/parser');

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
    return { kind: v.materialized ? 'materialized view' : 'view', name: v.key, dependsOn: v.dependsOn, owner: v.owner || null, indexes: v.indexes || [] };
  }
  const t = catalog.tables[asset.table];
  if (asset.kind === 'table') {
    return {
      kind: 'table', name: t.key, comment: t.comment, owner: t.owner, primaryKey: t.primaryKey,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, nullable: c.nullable, default: c.default, comment: c.comment })),
      foreignKeys: t.foreignKeys.map((f) => ({ columns: f.columns, references: `${f.refTable}(${(f.refColumns || []).join(', ')})`, onDelete: f.onDelete })),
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
      const target = fk.refColumns?.length ? fk.refColumns : catalog.tables[tName]?.primaryKey || [];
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
  // A view's own indexes (materialized views only); old catalogs do not have the field.
  if (asset.kind === 'view') indexes.push(...(catalog.views[tName]?.indexes || []));
  // Views that read the table, the column, or (for a view asset) the view itself.
  for (const v of Object.values(catalog.views)) {
    if (v.key === tName || !(v.dependsOn || []).includes(tName)) continue;
    if (asset.kind === 'column' && !viewReadsColumn(catalog, v, tName, asset.column)) continue;
    views.push({ view: v.key, materialized: v.materialized, owner: v.owner || null });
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
    .map((h) => ({ seq: h.seq, file: h.file, change: h.detail, kind: h.kind, issueKeys: h.issueKeys || [], note: h.note || null, author: h.author || null, at: h.at || null }));
}

/* ------------------------------------------------------------------ */
/* Work context (Jira + Confluence)                                    */
/* ------------------------------------------------------------------ */

const LIST_MAX = 10;
/** "A-1, A-2, A-3 and 4 more" */
const keyList = (items, max = 5) => `${items.slice(0, max).map((i) => i.key).join(', ')}${items.length > max ? ` and ${items.length - max} more` : ''}`;

const slimIssue = (i) => ({ key: i.key, summary: i.summary, type: i.type, status: i.status, assignee: i.assignee?.name || null, url: i.url });

/**
 * Share a lookup between calls of one request (a migration review touches many assets and
 * each would otherwise ask Jira the same question). The cache holds promises, so two calls
 * that start together still make one request. Only raw search results are cached; every
 * call filters them for its own asset.
 */
function cached(cache, key, fn) {
  if (!cache) return fn();
  if (!cache.has(key)) cache.set(key, fn());
  return cache.get(key);
}

/**
 * Pull Jira work items and Confluence pages related to the asset.
 * Work items come from two sources: keys recorded in migration history ("changed by"),
 * and a text search for mentions of the asset.
 */
async function workContext(catalog, asset, history, cache) {
  const historyKeys = [...new Set(history.flatMap((h) => h.issueKeys))];
  const notes = [];
  let viaApp = false;

  const byKey = new Map();
  const searches = [];
  if (historyKeys.length) {
    const jql = `key in (${historyKeys.join(',')})`;
    searches.push(cached(cache, `jira:${jql}`, () => searchIssues(jql, 50)).then((r) => { viaApp ||= r.viaApp; r.issues.forEach((i) => byKey.set(i.key, { ...i, via: 'migration' })); })
      .catch((e) => notes.push(`Could not load issues from migration history: ${e.message.slice(0, 120)}`)));
  }
  const mentionJql = jqlFor(asset, catalog);
  searches.push(cached(cache, `jira:${mentionJql}`, () => searchIssues(mentionJql, 50)).then((r) => {
    viaApp ||= r.viaApp;
    for (const i of r.issues) {
      if (!mentions(i.text, asset, catalog)) continue;
      const existing = byKey.get(i.key);
      byKey.set(i.key, { ...i, via: existing ? 'migration+mention' : 'mention', excerpt: snippet(i.text, asset) });
    }
  }).catch((e) => notes.push(`Jira search failed: ${e.message.slice(0, 120)}`)));

  const term = asset.kind === 'column' ? `${asset.table.split('.').pop()}.${asset.column}` : asset.table.split('.').pop();
  let pages = null;
  const cql = `type = page AND text ~ "${term.replace(/"/g, '')}" ORDER BY lastmodified DESC`;
  searches.push(cached(cache, `confluence:${cql}`, () => searchPages(cql, 15)).then((p) => {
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

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function fmtDate(iso) {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/**
 * Flag Confluence pages that were last edited before the latest appended change to the asset.
 * Only history entries that carry `at` (appended after the first import) count: a replace import
 * has no timestamps, and the time of the import says nothing about when the page was written.
 */
function flagStalePages(pages, history, assetId) {
  const dated = history.filter((h) => h.at && !Number.isNaN(Date.parse(h.at)));
  if (!dated.length) return pages;
  const latest = dated.reduce((a, b) => (Date.parse(b.at) > Date.parse(a.at) ? b : a));
  const changedAt = Date.parse(latest.at);
  return pages.map((pg) => {
    const edited = Date.parse(pg.lastModified);
    if (Number.isNaN(edited) || edited >= changedAt) return pg;
    return { ...pg, stale: true, staleReason: `Last edited before ${latest.file || 'a migration'} changed ${assetId} (${fmtDate(latest.at)})` };
  });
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

async function explainAsset(catalog, input, opts = {}) {
  const r = resolveAsset(catalog, input);
  if (!r.asset) return r;
  const asset = r.asset;
  const history = historyOf(catalog, asset);
  const work = await workContext(catalog, asset, history, opts.workCache);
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
      ...(h.at ? { at: h.at } : {}),
      workItems: h.issueKeys.map((k) => (issueByKey.has(k) ? slimIssue(issueByKey.get(k)) : { key: k })),
    })),
    dependencies: dependenciesOf(catalog, asset),
    openWork: work.openWork.slice(0, LIST_MAX).map(slimIssue),
    incidents: work.incidents.slice(0, LIST_MAX).map(slimIssue),
    otherMentions: work.pastWork.filter((i) => i.via === 'mention').slice(0, LIST_MAX).map(slimIssue),
    docs: flagStalePages(work.pages, history, asset.id),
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

/** Imperative phrase for "<phrase> <asset>": "Drop customers.full_name". */
const CHANGE_LABEL = { drop: 'Drop', rename: 'Rename', not_null: 'Make NOT NULL:', type: 'Change the type of', add: 'Add to', other: 'Change', modify: 'Change' };

/** Noun phrase with the right article, for "a rename of …" / "an addition": never "a add". */
const CHANGE_PHRASE = { drop: 'a drop', rename: 'a rename', not_null: 'a NOT NULL change', type: 'a type change', add: 'an addition', other: 'a change', modify: 'a change' };
const changePhrase = (kind) => CHANGE_PHRASE[kind] || CHANGE_PHRASE.other;

function describeChange(kind, id, change) {
  if (!change || kind === 'modify') return `Context for any change to ${id}`;
  const base = kind === 'not_null' ? `Make ${id} NOT NULL` : `${CHANGE_LABEL[kind]} ${id}`;
  // Repeat the caller's wording only when it adds something ("change type to bigint").
  const bare = String(change).trim().toLowerCase();
  return bare === kind || bare === 'drop' || bare === 'rename' || bare === 'add' ? base : `${base} (${change})`;
}

/* ------------------------------------------------------------------ */
/* Column types: what a change costs in Postgres                       */
/* ------------------------------------------------------------------ */

const INT_BYTES = { smallint: 2, int2: 2, smallserial: 2, integer: 4, int: 4, int4: 4, serial: 4, bigint: 8, int8: 8, bigserial: 8 };
const TYPE_WORD = '(?:bigint|int8|integer|int4|int2|int|smallint|numeric|decimal|real|double precision|float\\d*|text|varchar|character varying|char|character|uuid|boolean|bool|timestamptz|timestamp|date|jsonb|json)';
const TYPE_RE = new RegExp(`\\b(${TYPE_WORD})\\b(\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?`, 'gi');

/** The target type named in free text ("change type to bigint", "from integer to bigint"), or null. */
function targetTypeOf(change) {
  const s = String(change || '');
  const to = new RegExp(`\\bto\\s+(${TYPE_WORD})\\b(\\s*\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?`, 'i').exec(s);
  if (to) return normType(`${to[1]}${to[2] || ''}`).toLowerCase();
  const all = [...s.matchAll(TYPE_RE)];
  const last = all[all.length - 1];
  return last ? normType(`${last[1]}${last[2] || ''}`).toLowerCase() : null;
}

/** Coarse type family, to tell whether a key column and its foreign key can differ. */
function typeFamily(t) {
  const s = normType(t).toLowerCase().replace(/\(.*\)/, '').replace(/\s+unsigned$/, '');
  if (INT_BYTES[s]) return 'int';
  if (/^(numeric|decimal)$/.test(s)) return 'numeric';
  if (/^(text|varchar|character varying|char|character|bpchar)$/.test(s)) return 'text';
  if (/^(real|float\d*|double precision)$/.test(s)) return 'float';
  if (/^uuid$/.test(s)) return 'uuid';
  if (/^(bool|boolean)$/.test(s)) return 'bool';
  if (/^timestamp/.test(s)) return 'timestamp';
  return s || 'unknown';
}

/**
 * Does ALTER COLUMN ... TYPE rewrite the table in Postgres? true / false, or null when unsure.
 * Checked on PostgreSQL 17: integer to bigint, char(n) to varchar, text to varchar(n) and
 * narrowing a varchar rewrite the table and its indexes; widening a varchar or changing it to
 * text does not. Every ALTER TYPE still takes an ACCESS EXCLUSIVE lock.
 */
function typeChangeRewrites(from, to) {
  if (!from || !to) return null;
  const f = normType(from).toLowerCase();
  const t = normType(to).toLowerCase();
  if (f === t) return false;
  const vc = (x) => /^(?:varchar|character varying)(?:\((\d+)\))?$/.exec(x);
  const fv = vc(f);
  const tv = vc(t);
  if (fv && t === 'text') return false;
  if (fv && tv) {
    const fn = fv[1] ? Number(fv[1]) : Infinity;
    const tn = tv[1] ? Number(tv[1]) : Infinity;
    return !(tn >= fn);
  }
  if (f === 'text' && tv) return true;
  if (/^(?:char|character)\b/.test(f) && (tv || t === 'text')) return true;
  const ff = typeFamily(f);
  const tf = typeFamily(t);
  if (ff === 'int' && tf === 'int') return true;
  if (ff !== tf && !(ff === 'text' && tf === 'text')) return true;
  return null;
}

/* ------------------------------------------------------------------ */
/* assessImpact                                                        */
/* ------------------------------------------------------------------ */

const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
const nameList = (xs, max = 4) => `${xs.slice(0, max).join(', ')}${xs.length > max ? ` and ${xs.length - max} more` : ''}`;

/** Second-order effects: things that are not in the asset's own dependency lists but still move with it. */
function alsoAffectedOf(catalog, asset, kind, deps, ctx) {
  const out = [];
  const seen = new Set();
  const push = (item) => { if (!seen.has(item.object)) { seen.add(item.object); out.push(item); } };
  // Views that read the views affected (one level of chain).
  for (const v of deps.views) {
    for (const w of Object.values(catalog.views)) {
      if (w.key === asset.table || !(w.dependsOn || []).includes(v.view)) continue;
      if (deps.views.some((x) => x.view === w.key)) continue;
      push({ kind: 'view', object: w.key, how: `Reads ${v.view}, which reads ${asset.id}.`, owner: w.owner || null });
    }
  }
  if (kind !== 'type' || asset.kind !== 'column') return out;

  const t = catalog.tables[asset.table];
  const col = t?.columns.find((c) => c.name === asset.column);
  const wider = INT_BYTES[normType(ctx.fromType).toLowerCase()] === 4 && INT_BYTES[ctx.toType] === 8;
  // Foreign key columns that point at a key whose type changes.
  for (const r of deps.referencedBy) {
    const other = catalog.tables[r.table];
    for (const c of r.columns) {
      const oc = other?.columns.find((x) => x.name === c);
      push({
        kind: 'fk-column', object: `${r.table}.${c}`, owner: r.owner || null,
        how: ctx.pg
          ? `Foreign key to ${asset.id}${oc ? ` (currently ${oc.type})` : ''}. It keeps its own type: Postgres allows the mismatch when the types are compatible and refuses the change when they are not.`
          : `Foreign key to ${asset.id}. MySQL refuses to change a column used in a foreign key while foreign_key_checks is on, so it has to change with it.`,
      });
    }
  }
  // Same-named columns in tables linked by a foreign key that keep the old type.
  if (col && !GENERIC_COLUMNS.has(col.name) && col.name !== 'id') {
    // Tables linked to this one by any foreign key, in either direction (not only keys on this column).
    const inboundTables = Object.values(catalog.tables).filter((o) => o.key !== t.key && (o.foreignKeys || []).some((f) => f.refTable === t.key)).map((o) => o.key);
    const linked = new Set([...inboundTables, ...(t.foreignKeys || []).map((f) => f.refTable)]);
    for (const lk of linked) {
      const lt = catalog.tables[lk];
      const oc = lt?.columns.find((c) => c.name === col.name);
      if (!oc || normType(oc.type).toLowerCase() !== normType(col.type).toLowerCase()) continue;
      push({
        kind: 'column', object: `${lk}.${oc.name}`, owner: lt.owner || null,
        how: `Same name and type (${oc.type}) as ${asset.id}, in a table linked by a foreign key. It keeps ${oc.type}${ctx.toType ? ` while ${asset.id} becomes ${ctx.toType.toUpperCase()}` : ''}.${wider ? ` A value copied into it from ${asset.id} above 2,147,483,647 would not fit.` : ' Check that the two stay compatible.'}`,
      });
    }
  }
  return out;
}

/**
 * How risky is a change to a table, view or column? Score = sum of the breakdown lines, so the
 * number can always be explained.
 *
 * opts: excludeKeys   work items that describe this very change (not conflicts with it)
 *       workCache     Map shared between calls of one request
 *       kind, toType, dialect   used by reviewMigration, which already knows them
 */
async function assessImpact(catalog, input, change, opts = {}) {
  const r = resolveAsset(catalog, input);
  if (!r.asset) return r;
  const asset = r.asset;
  let kind = opts.kind || normaliseChange(change);
  // Type / NOT NULL changes only make sense for columns.
  if (asset.kind !== 'column' && (kind === 'type' || kind === 'not_null')) kind = 'modify';
  const dialect = opts.dialect || catalog.dialect || 'postgres';
  const pg = dialect !== 'mysql';
  const deps = dependenciesOf(catalog, asset);
  const history = historyOf(catalog, asset);
  const work = await workContext(catalog, asset, history, opts.workCache);
  // The work item that describes this very change is not a conflict with itself.
  const exclude = new Set(opts.excludeKeys || []);
  if (exclude.size) {
    for (const k of ['issues', 'openWork', 'incidents', 'pastWork', 'changedBy']) work[k] = work[k].filter((i) => !exclude.has(i.key));
  }
  const owners = ownersOf(catalog, asset, work);
  const def = definitionOf(catalog, asset);
  const colType = asset.kind === 'column' ? def.type : null;
  const toType = opts.toType ? normType(opts.toType).toLowerCase() : kind === 'type' ? targetTypeOf(change) : null;

  // Risk scoring: transparent, additive, explained line by line.
  const breakdown = [];
  const add = (factor, points, detail) => breakdown.push({ factor, points, detail });
  const fkTables = [...new Set(deps.referencedBy.map((d) => d.table))];
  const fkText = deps.referencedBy.map((d) => `${d.table}(${d.columns.join(', ')})`).join(', ');
  const viewNames = deps.views.map((v) => v.view);
  const anyMat = deps.views.some((v) => v.materialized);

  if (kind === 'rename') {
    // Postgres rewrites views and foreign keys to the new name by itself; the damage is outside the database.
    add('Callers of the old name', 4, `Every query, ORM model, report or job that uses the old name breaks${pg ? ' (relation or column "…" does not exist)' : ''}.`);
    if (fkTables.length) add('Referenced by other tables', fkTables.length, `${plural(fkTables.length, 'table')} ${fkTables.length === 1 ? 'has' : 'have'} foreign keys to it: ${nameList(deps.referencedBy.map((d) => `${d.table}(${d.columns.join(', ')})`))}.${pg ? ' The keys follow the rename, but it shows how many places depend on the name.' : ''}`);
    if (deps.views.length) {
      add('Views', pg ? 0 : 3 * deps.views.length, pg
        ? `${plural(deps.views.length, 'view')} ${deps.views.length === 1 ? 'reads' : 'read'} it (${nameList(viewNames)}). Postgres updates them to the new name automatically.`
        : `${plural(deps.views.length, 'view')} ${deps.views.length === 1 ? 'reads' : 'read'} it (${nameList(viewNames)}). MySQL does not update view definitions on a rename, so they break.`);
    }
  } else {
    if (deps.referencedBy.length) {
      const w = kind === 'drop' ? 3 : kind === 'type' ? 2 : 1;
      const tail = kind === 'drop' && pg ? ' Postgres refuses the drop unless you add CASCADE, which removes these foreign keys.'
        : kind === 'type' && pg ? ' Postgres does not make them follow: a compatible change leaves them with the old type, an incompatible one (text, uuid) is refused. Each referencing table is locked and scanned once to re-check the key.'
          : '';
      add('Foreign keys', w * deps.referencedBy.length, `${plural(deps.referencedBy.length, 'foreign key')} ${deps.referencedBy.length === 1 ? 'points' : 'point'} at it: ${fkText}.${tail}`);
    }
    if (deps.views.length) {
      const w = kind === 'drop' || (kind === 'type' && pg) ? 3 : 1;
      let tail = '';
      if (kind === 'type' && pg) tail = ' Postgres refuses to change the type of a column a view reads (ERROR: cannot alter type of a column used by a view or rule), so the view has to be dropped and recreated in the same transaction.';
      else if (kind === 'drop' && pg) tail = ' Postgres refuses the drop while they exist unless you add CASCADE, which drops them too (it only says so in a NOTICE).';
      else if (kind === 'drop') tail = ' They stay in place but fail when queried.';
      add('Views', w * deps.views.length, `${plural(deps.views.length, 'view')} ${deps.views.length === 1 ? 'reads' : 'read'} it: ${nameList(viewNames)}${anyMat ? ' (materialized)' : ''}.${tail}`);
    }
  }
  if (def.primaryKey === true && kind !== 'add' && kind !== 'rename') add('Primary key', 3, 'It is (part of) the primary key.');
  if (kind === 'drop') {
    add('Irreversible', 3, 'Dropping is irreversible: the data is gone unless you keep a backup or keep the column for a release.');
    if (deps.references.length) add('Own foreign keys', 1, `It holds foreign key(s) to ${deps.references.map((d) => d.references).join(', ')}; they go with it.`);
  }
  if (kind === 'not_null' && def.nullable) add('Existing NULLs', 2, 'Existing rows may contain NULLs; the migration fails or needs a backfill.');
  if (work.incidents.length) add('Past incidents', 2 * Math.min(work.incidents.length, 2), `${plural(work.incidents.length, 'past incident')} ${work.incidents.length === 1 ? 'involves' : 'involve'} it: ${keyList(work.incidents)}`);
  if (work.openWork.length) add('Open work', Math.min(work.openWork.length, 3), `${plural(work.openWork.length, 'open work item')} ${work.openWork.length === 1 ? 'touches' : 'touch'} it and may conflict: ${keyList(work.openWork)}`);
  if (deps.indexes.length && (kind === 'drop' || kind === 'type')) {
    add('Indexes', 1, `${plural(deps.indexes.length, 'index', 'indexes')} include it and will be ${kind === 'drop' ? 'dropped' : 'rebuilt'}.`);
  }
  const score = breakdown.reduce((n, b) => n + b.points, 0);
  const level = score >= 7 ? 'HIGH' : score >= 3 ? 'MEDIUM' : 'LOW';
  const reasons = breakdown.length ? breakdown.map((b) => b.detail) : ['No dependents, open work or incidents found.'];

  const alsoAffected = alsoAffectedOf(catalog, asset, kind, deps, { pg, fromType: colType, toType });

  /* Recommended steps, correct for the dialect. */
  const steps = [];
  const rewrites = kind === 'type' ? typeChangeRewrites(colType, toType) : null;
  if (kind === 'rename') {
    steps.push('Use expand/contract: add the new name, dual-write, backfill, switch readers, then drop the old name in a later release.');
    if (pg) steps.push('Search application queries, ORM models, reports, scheduled jobs and PL/pgSQL functions for the old name: Postgres follows the rename in views and foreign keys, but not in code. Constraint and index names also keep the old name.');
    else if (deps.views.length) steps.push(`Redefine ${nameList(viewNames)} after the rename: MySQL does not update view definitions.`);
  }
  if (kind === 'drop') {
    steps.push('Confirm nothing still reads it (views, reports, services) and remove readers first; drop in a separate, later migration.');
    if (pg && (deps.views.length || deps.referencedBy.length)) {
      const parts = [...(deps.views.length ? [`drop or rewrite ${nameList(viewNames)}`] : []), ...(deps.referencedBy.length ? [`drop the foreign keys in ${nameList(fkTables)}`] : [])];
      steps.push(`Do not rely on CASCADE: first ${parts.join(' and ')}. CASCADE would remove them without asking (Postgres only mentions it in a NOTICE).`);
    }
  }
  if (kind === 'type') {
    if (pg) {
      if (deps.views.length) {
        steps.push(`Drop ${nameList(viewNames)}, change the column, then recreate ${deps.views.length === 1 ? 'it' : 'them'}, all in one transaction. Dropping removes the view's indexes, grants and comments, so recreate those too.${anyMat ? ' CREATE MATERIALIZED VIEW fills the view again, which takes as long as its query; no REFRESH is needed afterwards.' : ''}`);
      }
      if (rewrites === true) steps.push('The ALTER rewrites the table and rebuilds its indexes under an ACCESS EXCLUSIVE lock, so reads and writes wait. For a big table, add a new column, backfill in batches, then switch readers and drop the old one.');
      else if (rewrites === false) steps.push('This change needs no table rewrite, but it still takes an ACCESS EXCLUSIVE lock; run it when no long transaction is open on the table.');
      else steps.push('Changing the type takes an ACCESS EXCLUSIVE lock and usually rewrites the table. For a big table, add a new column, backfill in batches, then switch readers and drop the old one.');
    } else {
      steps.push('MODIFY/CHANGE with a type change usually copies the whole table (ALGORITHM=COPY) and blocks writes meanwhile; for a big table use an online schema change tool, or add a new column and backfill.');
      if (deps.views.length) steps.push(`Check ${nameList(viewNames)}: they keep working but now return the new type.`);
    }
    if (deps.referencedBy.length) steps.push(`Change the foreign key columns in ${nameList(fkTables)} to the same type in the same migration.`);
    if (alsoAffected.some((a) => a.kind === 'column')) steps.push(`Decide about ${nameList(alsoAffected.filter((a) => a.kind === 'column').map((a) => a.object))}: it has the same name and type, so it likely needs the same change.`);
    steps.push('Check every reader handles the new type.');
  }
  if (kind === 'not_null') {
    steps.push(pg
      ? 'Backfill NULLs first. Then add CHECK (col IS NOT NULL) NOT VALID, run VALIDATE CONSTRAINT, and only then SET NOT NULL: Postgres skips the table scan once a validated check exists. (A plain SET NOT NULL scans the table under an ACCESS EXCLUSIVE lock.)'
      : 'Backfill NULLs first, then add the constraint with MODIFY; make sure no application still writes NULLs.');
  }
  if (kind === 'drop' && deps.referencedBy.length && !pg) steps.push(`Update or drop the foreign keys in ${nameList(fkTables)} first.`);
  if (work.openWork.length) steps.push(`Coordinate with the assignees of ${keyList(work.openWork, 3)} before merging.`);
  if (work.incidents.length) steps.push(`Re-read ${keyList(work.incidents, 3)} – this asset has caused incidents before.`);

  const notify = [owners.team, ...owners.people.map((p) => p.name), ...deps.referencedBy.map((d) => d.owner), ...deps.views.map((v) => v.owner), ...alsoAffected.map((a) => a.owner)].filter(Boolean);
  const notifyList = [...new Set(notify)];

  return {
    asset: asset.id,
    change: describeChange(kind, asset.id, change),
    changeKind: kind,
    risk: { level, score, reasons, breakdown },
    summary: { level, score, notify: notifyList.length, openWork: work.openWork.length, incidents: work.incidents.length },
    dependencies: deps,
    alsoAffected,
    openWork: work.openWork.slice(0, LIST_MAX).map(slimIssue),
    incidents: work.incidents.slice(0, LIST_MAX).map(slimIssue),
    ...(work.openWork.length > LIST_MAX || work.incidents.length > LIST_MAX ? { totals: { openWork: work.openWork.length, incidents: work.incidents.length } } : {}),
    owners,
    notify: notifyList,
    recommendedSteps: steps,
    docs: flagStalePages(work.pages, history, asset.id),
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
  return { tables, views, totalTables: Object.keys(catalog.tables).length, totalViews: Object.keys(catalog.views).length, sources: catalog.sources || [], updatedAt: catalog.updatedAt, dialect: catalog.dialect || 'postgres' };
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

/* ------------------------------------------------------------------ */
/* reviewMigration                                                     */
/* ------------------------------------------------------------------ */

const LEVEL_RANK = { LOW: 0, MEDIUM: 1, HIGH: 2 };
const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };
/** Most assets whose Jira/Confluence context a single review looks up; more would risk the function timeout. */
const MAX_ASSETS_LOOKED_UP = 15;

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

/** A catalog-shaped object even when the caller has no catalog yet (or an old one). */
function usableCatalog(catalog) {
  const c = catalog && typeof catalog === 'object' ? catalog : emptyCatalog();
  return { ...c, tables: c.tables || {}, views: c.views || {}, history: c.history || [] };
}

/** "Change type of payments.amount_cents to BIGINT": one line per history entry. */
function describeEntry(e) {
  const col = e.column ? `${e.table}.${e.column}` : e.table;
  switch (e.kind) {
    case 'create_table': return `Create table ${e.table}`;
    case 'create_view': return `Create ${e.materialized ? 'materialized ' : ''}view ${e.table}`;
    case 'create_index': return `Create index on ${e.table}${e.column ? `(${e.column})` : ''}`;
    case 'add_column': return `Add column ${col}${e.type ? ` ${e.type}` : ''}${e.notNull ? ' NOT NULL' : ''}`;
    case 'add_foreign_key': return `Add foreign key on ${col}${e.refTable ? ` to ${e.refTable}` : ''}`;
    case 'add_constraint': return `Add constraint on ${e.table}`;
    case 'drop_column': return `Drop column ${col}`;
    case 'drop_table': return `Drop table ${e.table}`;
    case 'drop_view': return `Drop view ${e.table}`;
    case 'drop_constraint': return `Drop constraint on ${e.table}`;
    case 'rename_table': return `Rename table ${e.previousName} to ${e.table}`;
    case 'rename_column': return `Rename column ${e.table}.${e.previousName} to ${e.column}`;
    case 'alter_column':
      if (e.op === 'type') return `Change type of ${col} to ${e.toType}`;
      if (e.op === 'set_not_null') return `Make ${col} NOT NULL`;
      if (e.op === 'drop_not_null') return `Allow NULL in ${col}`;
      if (e.op === 'set_default') return `Set the default of ${col}`;
      if (e.op === 'drop_default') return `Remove the default of ${col}`;
      return `Change ${col}`;
    default: return e.detail || 'Change';
  }
}

function statementKind(e) {
  if (!e) return 'other';
  if (e.kind === 'create_table' || e.kind === 'create_view') return 'create';
  if (e.kind === 'create_index') return 'index';
  if (e.kind.startsWith('add_')) return 'add';
  if (e.kind.startsWith('drop_')) return 'drop';
  if (e.kind.startsWith('rename_')) return 'rename';
  if (e.kind === 'alter_column') return e.op === 'type' ? 'type' : e.op === 'set_not_null' ? 'not_null' : 'other';
  return 'other';
}

/** Asset id the entry is about (the name it has in the catalog before the migration for renames). */
function entryAsset(e) {
  if (e.kind === 'rename_table') return e.previousName;
  if (e.kind === 'rename_column') return `${e.table}.${e.previousName}`;
  if (e.column && e.kind !== 'create_index' && e.kind !== 'add_foreign_key') return `${e.table}.${e.column}`;
  return e.table;
}

function familiesDiffer(a, b) {
  return typeFamily(a) !== typeFamily(b);
}

async function reviewInner(catalog, sql, opts) {
  const original = usableCatalog(catalog);
  const cache = opts.workCache || new Map();
  const parsed = parseSql(String(sql || ''), original, { source: opts.source || null });
  const facts = (parsed.stmtFacts || []).filter((f) => !f.control);
  const dialect = parsed.dialect === 'mysql' ? 'mysql' : 'postgres';
  const pg = dialect === 'postgres';

  /* Findings, grouped per statement. `short` is the one-clause form used in the headline. */
  const stmts = new Map(facts.map((f) => [f.index, {
    index: f.index, file: f.file || null, sql: f.sql, change: '', asset: null, kind: 'other', risk: null, findings: [],
  }]));
  const shorts = new Map();
  const add = (index, severity, code, text, fix, short) => {
    const finding = { severity, code, text, ...(fix ? { fix } : {}) };
    shorts.set(finding, short || text);
    stmts.get(index).findings.push(finding);
    return finding;
  };
  const tableType = (key, col) => (parsed.tables[key] || original.tables[key])?.columns.find((c) => c.name === col)?.type;
  const viewLabel = (k) => (parsed.views[k] || original.views[k])?.materialized ? `materialized view ${k}` : `view ${k}`;

  // Keys named in the SQL, then the one the caller passed in.
  const issueKeys = [];
  for (const f of facts) for (const k of f.issueKeys) if (!issueKeys.includes(k)) issueKeys.push(k);
  const callerKey = String(opts.issueKey || '').trim().toUpperCase();
  if (callerKey && !issueKeys.includes(callerKey)) issueKeys.push(callerKey);
  const excludeKeys = [...new Set([...issueKeys, ...(opts.excludeKeys || [])])];

  /* What gets dropped or altered in this migration decides what is "already handled". */
  const entries = facts.flatMap((f) => f.entries.map((e) => ({ ...e, stmt: f.index, inTransaction: f.inTransaction })));
  const recreatedViews = new Set(entries.filter((e) => e.kind === 'create_view' && (e.replacedExisting || entries.some((d) => d.kind === 'drop_view' && d.table === e.table && d.stmt <= e.stmt))).map((e) => e.table));
  const droppedHere = new Set(entries.filter((d) => d.kind === 'drop_view' && !recreatedViews.has(d.table)).map((d) => d.table));
  const typeChangedHere = new Set(entries.filter((e) => e.kind === 'alter_column' && e.op === 'type').map((e) => `${e.table}.${e.column}`));

  /* Which pre-existing assets does the migration touch, and how? Looked up once each. */
  const targets = new Map();
  const targetOf = (e) => {
    if (e.cascaded || e.existedBefore === false) return null;
    let assetId = entryAsset(e);
    let kind = 'modify';
    let toType = null;
    switch (e.kind) {
      case 'drop_column': case 'drop_table': kind = 'drop'; break;
      case 'drop_view': kind = recreatedViews.has(e.table) ? 'modify' : 'drop'; break;
      case 'rename_table': case 'rename_column': kind = 'rename'; break;
      case 'alter_column':
        if (e.op === 'type') { kind = 'type'; toType = e.toType; } else if (e.op === 'set_not_null') kind = 'not_null';
        break;
      case 'add_column': case 'add_foreign_key': case 'add_constraint': case 'create_index': assetId = e.table; break;
      case 'create_view': if (!e.replacedExisting) return null; break;
      default: return null;
    }
    if (!resolveAsset(original, assetId).asset) return null;
    return { assetId, kind, toType, scored: kind !== 'modify' || e.kind === 'drop_view' };
  };
  const keyOf = (t) => `${t.assetId}|${t.kind}|${t.toType || ''}`;
  for (const e of entries) {
    const t = targetOf(e);
    if (t && !targets.has(keyOf(t))) targets.set(keyOf(t), { ...t, change: `${t.kind} ${t.assetId}${t.toType ? ` to ${t.toType}` : ''}` });
    e.targetKey = t ? keyOf(t) : null;
    e.scored = !!t?.scored;
  }
  const looked = [...targets.values()];
  const lookedAssets = new Set();
  const toAssess = looked.filter((t) => { lookedAssets.add(t.assetId); return lookedAssets.size <= MAX_ASSETS_LOOKED_UP; });
  const results = new Map();
  await Promise.all(toAssess.map(async (t) => {
    const r = await assessImpact(original, t.assetId, t.change, { kind: t.kind, toType: t.toType, dialect, excludeKeys, workCache: cache }).catch(() => null);
    if (r && r.risk) results.set(keyOf(t), r);
  }));

  /* Statement summaries and rule-based findings. */
  const stmtEntries = new Map();
  for (const e of entries) { if (!stmtEntries.has(e.stmt)) stmtEntries.set(e.stmt, []); stmtEntries.get(e.stmt).push(e); }
  const droppedSoFar = new Set();
  const notedRecreate = new Set();
  for (const f of facts) {
    const S = stmts.get(f.index);
    const es = stmtEntries.get(f.index) || [];
    const main = es.filter((e) => !e.cascaded);
    S.kind = statementKind(main[0]);
    S.asset = main[0] ? entryAsset(main[0]) : null;
    S.change = main.slice(0, 3).map(describeEntry).join('; ') || clip(f.sql, 80);
    if (main.length > 3) S.change += `; and ${main.length - 3} more`;
    for (const e of main) {
      const r = e.scored && results.get(e.targetKey);
      if (r && (!S.risk || r.risk.score > S.risk.score)) S.risk = { level: r.risk.level, score: r.risk.score };
    }
    if (!f.understood) {
      add(f.index, 'info', 'not-understood', `Not understood, not reviewed: ${clip(f.sql, 100)}`, 'Check this statement by hand.');
      continue;
    }
    for (const u of f.unrecognised) add(f.index, 'info', 'partly-understood', `Part of this ALTER TABLE is not analysed: ${clip(u, 80)}.`, 'Check that part by hand.');

    for (const e of es) {
      const existed = e.existedBefore !== false;
      const col = e.column ? `${e.table}.${e.column}` : e.table;

      if (e.kind === 'alter_column' && e.op === 'type') {
        const views = e.dependents?.views || [];
        if (pg && views.length) {
          add(f.index, 'error', 'alter-type-view', `Postgres refuses to change the type of ${col} while ${nameList(views.map(viewLabel))} ${views.length === 1 ? 'reads' : 'read'} it: ERROR: cannot alter type of a column used by a view or rule (DETAIL: rule _RETURN on ${viewLabel(views[0]).replace(/ \S+$/, '')} ${views[0]} depends on column "${e.column}"). It applies to any column a view reads, even a filter column, and to a harmless widening.`,
            `Drop ${nameList(views)} before the ALTER and recreate ${views.length === 1 ? 'it' : 'them'} after the ALTER, in the same transaction. Recreate the indexes, grants and comments too.`,
            `Postgres refuses to change ${col} while ${nameList(views)} ${views.length === 1 ? 'reads' : 'read'} it`);
        }
        if (pg) {
          for (const fk of e.dependents?.fks || []) {
            const ref = tableType(fk.table, fk.columns[0]);
            if (ref && familiesDiffer(ref, e.toType)) {
              add(f.index, 'error', 'fk-type-incompatible', `Postgres refuses to change ${col} to ${e.toType} while ${fk.table}.${fk.columns[0]} (${ref}) references it: ERROR: foreign key constraint … cannot be implemented (incompatible types).`,
                'Drop the foreign keys, change all the columns, then add the keys back, in one transaction.', `Postgres refuses to change ${col} to ${e.toType} while ${fk.table}.${fk.columns[0]} references it`);
            }
          }
          for (const fk of e.outboundFks || []) {
            const ref = tableType(fk.refTable, fk.refColumns?.[0] || (parsed.tables[fk.refTable]?.primaryKey || [])[0]);
            if (ref && familiesDiffer(ref, e.toType)) {
              add(f.index, 'error', 'fk-type-incompatible', `Postgres refuses to change ${col} to ${e.toType} because it references ${fk.refTable} (${ref}): ERROR: foreign key constraint … cannot be implemented (incompatible types).`,
                'Drop the foreign key first, change both columns, then add the key back, in one transaction.', `Postgres refuses to change ${col} to ${e.toType} while it references ${fk.refTable}`);
            }
          }
        }
        if (existed) {
          if (pg) {
            const rw = typeChangeRewrites(e.fromType, e.toType);
            if (rw === false) add(f.index, 'warn', 'alter-type-lock', `Changing ${col} to ${e.toType} needs no table rewrite, but ALTER TYPE still takes an ACCESS EXCLUSIVE lock on ${e.table}, so it waits behind any long transaction there and blocks everything queued behind it.`, 'Run it when no long transaction is open on the table, with a lock_timeout set.');
            else add(f.index, 'warn', 'table-rewrite', `${rw === true ? `Changing ${col} from ${e.fromType} to ${e.toType} rewrites the whole table and rebuilds its indexes` : `Changing the type of ${col} takes an ACCESS EXCLUSIVE lock and usually rewrites the table`}${rw === true ? ' while holding an ACCESS EXCLUSIVE lock' : ''}, so reads and writes on ${e.table} wait until it finishes.`,
              'For a big table, add a new column, backfill it in batches, switch readers over, then drop the old column.');
          } else {
            add(f.index, 'warn', 'mysql-table-copy', `Changing the type of ${col} with ${e.via || 'MODIFY'} usually makes MySQL copy the whole table (ALGORITHM=COPY), and writes to ${e.table} wait until the copy finishes.`,
              'For a big table use an online schema change tool, or add a new column, backfill it and switch readers over.');
          }
        }
      }

      if (e.kind === 'alter_column' && e.op === 'set_not_null' && pg && existed) {
        if (e.skipsScan) add(f.index, 'info', 'set-not-null-no-scan', `A validated CHECK (${e.column} IS NOT NULL) exists, so Postgres skips the table scan for SET NOT NULL here (it still takes a brief ACCESS EXCLUSIVE lock).`);
        else {
          add(f.index, 'warn', 'set-not-null-scan', `SET NOT NULL scans the whole of ${e.table} under an ACCESS EXCLUSIVE lock, and fails with 'column "${e.column}" of relation "${e.table}" contains null values' if any row is NULL.`,
            `ALTER TABLE ${e.table} ADD CONSTRAINT ${e.column}_not_null CHECK (${e.column} IS NOT NULL) NOT VALID; then ALTER TABLE ${e.table} VALIDATE CONSTRAINT ${e.column}_not_null; then SET NOT NULL. VALIDATE only takes a SHARE UPDATE EXCLUSIVE lock, and the final SET NOT NULL then skips the scan.`);
        }
      }

      if (e.kind === 'add_column' && existed) {
        if (e.notNull && !e.hasDefault) {
          if (pg) {
            add(f.index, 'error', 'add-not-null-no-default', `Postgres refuses ADD COLUMN ${e.column} NOT NULL without a DEFAULT when ${e.table} has rows: ERROR: column "${e.column}" of relation "${e.table}" contains null values.`,
              `Add the column with a DEFAULT, or add it nullable, backfill it, then SET NOT NULL.`, `Postgres refuses to add ${col} as NOT NULL without a default`);
          } else {
            add(f.index, 'info', 'add-not-null-implicit-default', `${col} is NOT NULL without a DEFAULT, so MySQL fills existing rows with the type's implicit default (0, an empty string, a zero date).`, 'Give it an explicit DEFAULT or backfill real values.');
          }
        }
        if (pg && e.volatileDefault) {
          add(f.index, 'warn', 'volatile-default-rewrite', `The default${e.defaultExpr ? ` ${e.defaultExpr}` : ''} is evaluated per row, so Postgres rewrites the whole of ${e.table} under an ACCESS EXCLUSIVE lock. A constant or now() default would not rewrite.`,
            'Add the column without a default, set the default for new rows, and backfill existing rows in batches.');
        }
      }

      if (e.kind === 'add_foreign_key' && pg && existed && !e.notValid) {
        add(f.index, 'warn', 'fk-validates-table', `Adding the foreign key takes SHARE ROW EXCLUSIVE locks on ${e.table}${e.refTable ? ` and ${e.refTable}` : ''} and scans ${e.table} to check every row, so writes to both tables wait.`,
          `Add it with NOT VALID in its own short transaction (it skips the scan but takes the same locks until commit), then run ALTER TABLE ${e.table} VALIDATE CONSTRAINT … in a later step, which only takes SHARE UPDATE EXCLUSIVE.`);
      }

      if (e.kind === 'create_index' && pg && !e.onView) {
        if (e.concurrently && f.inTransaction) {
          add(f.index, 'error', 'concurrently-in-transaction', 'Postgres refuses CREATE INDEX CONCURRENTLY inside a transaction block: ERROR: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.',
            'Move it out of BEGIN … COMMIT, into its own migration step.', 'CREATE INDEX CONCURRENTLY cannot run inside a transaction block');
        } else if (!e.concurrently && existed) {
          add(f.index, 'warn', 'index-blocks-writes', `CREATE INDEX holds a SHARE lock on ${e.table} for the whole build, so inserts, updates and deletes wait (reads still work).`,
            'Use CREATE INDEX CONCURRENTLY, in its own migration step outside a transaction block.');
        }
      }

      if ((e.kind === 'drop_column' || e.kind === 'drop_table') && !e.cascaded) {
        const what = e.kind === 'drop_table' ? `table ${e.table}` : `column ${col}`;
        const deps = e.dependents || { views: [], fks: [] };
        const parts = [...(deps.views || []).map(viewLabel), ...(deps.fks || []).map((d) => `foreign key ${d.table}(${d.columns.join(', ')})`)];
        if (parts.length && pg && !e.cascade) {
          add(f.index, 'error', 'drop-has-dependents', `Postgres refuses to drop ${what} because other objects depend on it: ${nameList(parts, 6)}. ERROR: cannot drop ${e.kind === 'drop_table' ? 'table' : 'column'} … because other objects depend on it.`,
            `Drop or change ${nameList(parts, 6)} first, or use CASCADE if losing ${parts.length === 1 ? 'it' : 'them'} is intended.`, `Postgres refuses to drop ${what} while ${nameList(parts, 3)} depend${parts.length === 1 ? 's' : ''} on it`);
        } else if (parts.length && pg && e.cascade) {
          add(f.index, 'warn', 'cascade-drops', `CASCADE also drops ${nameList(parts, 6)} (Postgres only mentions it in a NOTICE). ${e.kind === 'drop_table' && (deps.fks || []).length ? 'The tables with those foreign keys stay, but lose the key.' : ''}`.trim(),
            'List what depends on it first and drop or recreate those objects on purpose.');
        } else if ((deps.views || []).length && !pg) {
          add(f.index, 'warn', 'dependent-views-break', `${nameList(deps.views)} read${deps.views.length === 1 ? 's' : ''} ${what}. MySQL lets you drop it, but the ${deps.views.length === 1 ? 'view then fails' : 'views then fail'} when queried.`, 'Update or drop those views in the same migration.');
        }
        if (existed && (e.kind === 'drop_column' || e.known !== false)) {
          add(f.index, 'warn', 'irreversible-drop', `Dropping ${what} deletes its data for good, unless you have a backup.`,
            e.kind === 'drop_table' ? 'Rename it and drop it in a later release, once nothing reads it.' : 'Stop reading it first and drop it in a later migration.');
        }
      }
      if (e.kind === 'drop_view' && !e.cascaded) {
        const readers = e.dependents?.views || [];
        if (pg && readers.length && !e.cascade) {
          add(f.index, 'error', 'drop-has-dependents', `Postgres refuses to drop ${viewLabel(e.table)} because ${nameList(readers.map(viewLabel))} ${readers.length === 1 ? 'reads' : 'read'} it: ERROR: cannot drop ${e.materialized ? 'materialized ' : ''}view ${e.table} because other objects depend on it.`,
            `Drop ${nameList(readers)} first, or use CASCADE if losing ${readers.length === 1 ? 'it' : 'them'} is intended.`, `Postgres refuses to drop ${e.table} while ${nameList(readers)} reads it`);
        } else if (pg && readers.length && e.cascade) {
          add(f.index, 'warn', 'cascade-drops', `CASCADE also drops ${nameList(readers.map(viewLabel))} (Postgres only mentions it in a NOTICE).`, 'List what depends on the view first.');
        }
        droppedSoFar.add(e.table);
      }
      if (e.cascaded && e.kind === 'drop_view') droppedSoFar.add(e.table);

      if ((e.kind === 'rename_table' || e.kind === 'rename_column') && existed) {
        const from = e.kind === 'rename_table' ? e.previousName : `${e.table}.${e.previousName}`;
        const to = e.kind === 'rename_table' ? e.table : e.column;
        const views = e.dependents?.views || [];
        const text = pg
          ? `Renaming ${from} to ${to}: Postgres updates views and foreign keys to the new name, but every query, ORM model, report, job or function that uses the old name breaks (relation or column "…" does not exist). Constraint and index names keep the old name.`
          : `Renaming ${from} to ${to} breaks every query, ORM model, report or job that uses the old name${views.length ? `, and the ${views.length === 1 ? 'view' : 'views'} that read${views.length === 1 ? 's' : ''} it (${nameList(views)}), because MySQL does not update view definitions` : ''}.`;
        add(f.index, 'warn', 'rename-breaks-callers', text,
          'Use expand/contract: add the new name, move readers over, then drop the old one in a later release.');
        if (e.kind === 'rename_column' && e.op === 'type' && !pg) {
          add(f.index, 'warn', 'mysql-table-copy', `CHANGE also alters the type of ${col}, which usually makes MySQL copy the whole table (ALGORITHM=COPY) while writes wait.`, 'Split the rename and the type change, and use an online schema change tool for the type change.');
        }
      }

      if (e.kind === 'alter_column' && !pg && e.via === 'MODIFY' && e.op === 'set_not_null' && existed) {
        add(f.index, 'info', 'mysql-set-not-null', `MODIFY to NOT NULL fails if ${col} contains NULLs (in strict mode).`, 'Backfill NULLs first.');
      }

      if (e.kind === 'create_table') {
        const owner = parsed.tables[e.table]?.owner;
        if (!owner) {
          add(f.index, 'warn', 'new-table-no-owner', `New table ${e.table} has no owner, so nobody is listed to ask about it or notify when it changes.`,
            `Add "-- owner: <team>" above the CREATE TABLE.`);
        }
      }

      if (e.kind === 'create_view') {
        if (droppedSoFar.has(e.table) && !notedRecreate.has(e.table)) {
          notedRecreate.add(e.table);
          const old = original.views[e.table];
          const hadIndexes = (old?.indexes || []).length;
          const reIndexed = entries.some((x) => x.kind === 'create_index' && x.onView && x.table === e.table && x.stmt > e.stmt);
          const mat = e.materialized;
          add(f.index, 'info', 'view-recreated', `${e.table} is dropped and recreated in this migration, so it is unavailable in between and its indexes, grants and comments are lost.${mat ? ' Creating a materialized view fills it again, which takes as long as its query, and no REFRESH is needed afterwards.' : ''}${hadIndexes && !reIndexed ? ` It had ${plural(hadIndexes, 'index', 'indexes')} (${nameList(old.indexes.map((i) => i.name || `on (${i.columns.join(', ')})`))}) that nothing here recreates.` : ''}`,
            f.inTransaction ? 'Recreate its indexes, grants and comments in this same transaction.' : 'Run the migration in one transaction (BEGIN … COMMIT) so other sessions wait instead of finding the view missing, and recreate its indexes, grants and comments.');
        }
        if (e.noData && !facts.some((x) => x.refresh === e.table)) {
          add(f.index, 'warn', 'view-not-populated', `${e.table} is created WITH NO DATA, so querying it fails ('materialized view "${e.table}" has not been populated') until it is refreshed.`, `Run REFRESH MATERIALIZED VIEW ${e.table} after creating it, or drop WITH NO DATA.`);
        }
      }
    }
  }

  /* Work items the SQL implements. */
  const implementsList = [];
  if (issueKeys.length) {
    const jql = `key in (${issueKeys.join(',')})`;
    const found = await cached(cache, `jira:${jql}`, () => searchIssues(jql, 50)).then((r) => r.issues || []).catch(() => []);
    for (const k of issueKeys) {
      const i = found.find((x) => x.key === k);
      implementsList.push(i ? { key: k, summary: i.summary, status: i.status, url: i.url } : { key: k });
    }
  }
  const firstStmt = facts[0]?.index;
  for (const imp of implementsList) {
    const carrier = facts.find((f) => f.issueKeys.includes(imp.key));
    const idx = carrier ? carrier.index : firstStmt;
    if (idx === undefined) continue;
    add(idx, 'info', 'implements', `This migration implements ${imp.key}${imp.summary ? `: ${imp.summary}` : ''}${imp.status ? ` (${imp.status})` : ''}.`);
  }
  if (!issueKeys.length && facts.length) {
    add(firstStmt, 'warn', 'no-issue-key', 'No Jira work item key appears in the SQL, so this change cannot be linked to the work behind it.',
      'Put the key in a comment above the statement, e.g. "-- PAY-123 why this changes", or pass issueKey.');
  }

  /* Conflicts, incidents and second-order effects, from the impact of each touched asset. */
  const conflicts = [];
  const incidents = [];
  const notify = [];
  const alsoDone = new Set();
  for (const f of facts) {
    const S = stmts.get(f.index);
    const seenAssets = new Set();
    for (const e of stmtEntries.get(f.index) || []) {
      const r = e.targetKey && results.get(e.targetKey);
      if (!r) continue;
      notify.push(...r.notify);
      if (seenAssets.has(r.asset)) continue;
      seenAssets.add(r.asset);
      if (r.openWork.length) {
        for (const i of r.openWork) mergeByKey(conflicts, { key: i.key, summary: i.summary, status: i.status, assignee: i.assignee, url: i.url, asset: r.asset });
        const who = [...new Set(r.openWork.map((i) => i.assignee).filter(Boolean))];
        add(f.index, 'warn', 'open-work-conflict', `Other open work touches ${r.asset}: ${r.openWork.slice(0, 3).map((i) => `${i.key} "${clip(i.summary, 60)}"`).join(', ')}${r.openWork.length > 3 ? ` and ${r.openWork.length - 3} more` : ''}.`,
          who.length ? `Check with ${nameList(who, 3)} before merging.` : 'Check with the people on those work items before merging.');
      }
      if (r.incidents.length) {
        for (const i of r.incidents) mergeByKey(incidents, { key: i.key, summary: i.summary, status: i.status, url: i.url, asset: r.asset });
        add(f.index, 'info', 'past-incidents', `${plural(r.incidents.length, 'past incident')} ${r.incidents.length === 1 ? 'involved' : 'involved'} ${r.asset}: ${r.incidents.slice(0, 3).map((i) => `${i.key} "${clip(i.summary, 60)}"`).join(', ')}.`);
      }
      for (const a of r.alsoAffected || []) {
        if (alsoDone.has(a.object)) continue;
        if (a.kind === 'view' && (droppedHere.has(a.object) || recreatedViews.has(a.object))) continue;
        if (a.kind !== 'view' && typeChangedHere.has(a.object)) continue;
        alsoDone.add(a.object);
        if (a.kind === 'view') add(f.index, 'info', 'also-affected', `${a.object} reads a view this change affects: ${a.how}`);
        else add(f.index, 'warn', 'also-affected', `${a.object} is affected too. ${a.how}`, `Check ${a.object}${a.owner ? ` with ${a.owner}` : ''} and change it in the same migration if it needs the same type.`);
      }
    }
    S.findings.sort((x, y) => SEVERITY_RANK[x.severity] - SEVERITY_RANK[y.severity]);
  }
  if (looked.length > toAssess.length) {
    const extra = new Set(looked.slice(toAssess.length).map((t) => t.assetId)).size;
    if (firstStmt !== undefined) add(firstStmt, 'info', 'lookup-limit', `Jira and Confluence context was looked up for the first ${MAX_ASSETS_LOOKED_UP} touched objects; ${extra} more were not looked up.`);
  }

  /* Verdict. `level` is the impact (who and what is affected); `blocking` is whether it runs. */
  const statements = [...stmts.values()];
  const all = statements.flatMap((s) => s.findings);
  const errors = all.filter((x) => x.severity === 'error');
  const warnings = all.filter((x) => x.severity === 'warn').length;
  let level = 'LOW';
  for (const s of statements) if (s.risk && LEVEL_RANK[s.risk.level] > LEVEL_RANK[level]) level = s.risk.level;
  const understood = facts.filter((f) => f.understood).length;
  let headline;
  if (!facts.length || !understood) headline = `Nothing to review: no statement could be understood. Impact: ${level}.`;
  else if (errors.length) {
    const first = shorts.get(errors[0]);
    headline = `Will fail as written: ${first}${errors.length > 1 ? ` (and ${plural(errors.length - 1, 'more error')})` : ''}. Impact if fixed: ${level}.`;
  } else if (warnings) headline = `Runs as written, with ${plural(warnings, 'warning')}. Impact: ${level}.`;
  else headline = `No issues found. Impact: ${level}.`;

  return {
    verdict: { level, blocking: errors.length > 0, errors: errors.length, warnings, headline },
    statements,
    notify: [...new Set(notify)],
    issueKeys,
    implements: implementsList,
    conflicts,
    incidents,
    dialect,
    parsed: { statements: facts.length, understood, skipped: facts.length - understood },
  };
}

/**
 * Review a whole migration against the catalog: what will fail, what will lock, who is affected.
 * Never throws: unreadable SQL comes back as "not understood" findings.
 * @param {object|null} catalog  the stored catalog, or null when none was imported yet
 * @param {string} sql           the migration
 * @param {object} [opts]        { issueKey, source, workCache, excludeKeys }
 */
/**
 * Add a work item to a list once per key. When it shows up again for another asset, the asset is
 * appended ("payments.amount_cents, daily_revenue"), so the review lists each incident or
 * conflicting item once.
 */
function mergeByKey(list, item) {
  const existing = list.find((c) => c.key === item.key);
  if (!existing) { list.push(item); return; }
  const assets = String(existing.asset || '').split(', ').filter(Boolean);
  if (item.asset && !assets.includes(item.asset)) existing.asset = [...assets, item.asset].join(', ');
}

async function reviewMigration(catalog, sql, opts = {}) {
  try {
    return await reviewInner(catalog, sql, opts || {});
  } catch (e) {
    return {
      verdict: { level: 'LOW', blocking: false, errors: 0, warnings: 0, headline: 'The review could not be completed. Impact: unknown.' },
      statements: [{ index: 0, file: null, sql: clip(String(sql || ''), 400), change: '', asset: null, kind: 'other', risk: null, findings: [{ severity: 'info', code: 'review-failed', text: `The review stopped early: ${clip(e?.message || String(e), 160)}`, fix: 'Check the SQL by hand.' }] }],
      notify: [], issueKeys: [], implements: [], conflicts: [], incidents: [], dialect: catalog?.dialect || 'postgres',
      parsed: { statements: 0, understood: 0, skipped: 0 },
    };
  }
}

module.exports = {
  mentionsAsset: mentions, resolveAsset, explainAsset, assessImpact, reviewMigration, listAssets, findAssetsInText, quickSummary,
  dependenciesOf, mentions, jqlFor, normaliseChange, changePhrase, typeChangeRewrites,
};
