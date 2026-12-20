/**
 * Tolerant SQL DDL / migration parser.
 *
 * Turns a blob of SQL (a schema dump, or a sequence of migration files concatenated together)
 * into a catalog of tables, columns, foreign keys, indexes and views, plus a change history.
 *
 * Design goals:
 *  - Never throw on unknown syntax: statements we do not understand are counted and skipped.
 *  - Understand the common Postgres and MySQL forms of CREATE/ALTER/DROP/COMMENT.
 *  - Keep the comments that precede each statement, because that is where teams write
 *    "why" context: Jira issue keys (PAY-123), owners (-- owner: Payments team) and
 *    migration file markers (-- file: 2024_05_01_add_refunds.sql).
 */

const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;

/* ------------------------------------------------------------------ */
/* Statement splitting                                                 */
/* ------------------------------------------------------------------ */

/**
 * Split SQL text into statements, keeping the comments that appear before each statement.
 * Handles '...' strings, "..." and `...` identifiers, $tag$...$tag$ bodies, -- and /* *\/ comments.
 * @returns {{ sql: string, comments: string[] }[]}
 */
function splitStatements(text) {
  const out = [];
  let buf = '';
  let comments = [];
  let i = 0;
  const n = text.length;

  const flush = () => {
    const sql = buf.trim();
    if (sql) {
      out.push({ sql, comments });
      comments = [];
    }
    buf = '';
  };

  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];

    // Line comment
    if (ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comments.push(text.slice(i + 2, stop).trim());
      i = stop + 1;
      continue;
    }
    // MySQL '#' line comment (only at start of a line / statement)
    if (ch === '#' && buf.trim() === '') {
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      comments.push(text.slice(i + 1, stop).trim());
      i = stop + 1;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end;
      comments.push(text.slice(i + 2, stop).trim());
      i = stop + 2;
      continue;
    }
    // Quoted strings / identifiers
    if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === ch) {
          if (text[j + 1] === ch) { j += 2; continue; } // escaped by doubling
          break;
        }
        if (text[j] === '\\' && ch === "'") { j += 2; continue; }
        j++;
      }
      buf += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    // Dollar-quoted body ($$ ... $$ or $tag$ ... $tag$)
    if (ch === '$') {
      const m = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = text.indexOf(tag, i + tag.length);
        const stop = end === -1 ? n : end + tag.length;
        buf += text.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      flush();
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  // Trailing comments with no statement (e.g. a file marker at the very end) are dropped.
  return out;
}

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Split on commas that are not inside parentheses or quotes. */
function splitTopLevel(s, sep = ',') {
  const parts = [];
  let depth = 0;
  let cur = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === sep && depth === 0) { parts.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

/** Strip quoting from an identifier: "Orders" / `orders` / [orders] -> orders */
function unquote(id) {
  return String(id || '').trim().replace(/^["`\[]|["`\]]$/g, '');
}

/**
 * Normalise a possibly schema-qualified name. Returns { key, name, schema }.
 * key is lower-case; the default schemas (public, dbo) are dropped from the key.
 */
function normName(raw) {
  const parts = String(raw || '').trim().split('.').map(unquote).filter(Boolean);
  const name = (parts.pop() || '').toLowerCase();
  const schema = (parts.pop() || '').toLowerCase();
  const key = schema && !['public', 'dbo'].includes(schema) ? `${schema}.${name}` : name;
  return { key, name, schema: schema || null };
}

/** Pull "(a, b)" column lists into ['a','b'] */
function colList(s) {
  return splitTopLevel(String(s || '').replace(/^\(|\)$/g, '')).map((c) => unquote(c.split(/\s+/)[0]).toLowerCase()).filter(Boolean);
}

/** Read the first balanced (...) group starting at or after index `from`. */
function readParens(s, from = 0) {
  const start = s.indexOf('(', from);
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '(') depth++;
    if (s[i] === ')') { depth--; if (depth === 0) return { inner: s.slice(start + 1, i), end: i + 1, start }; }
  }
  return null;
}

const IDENT = '(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[\\w$]+)';
const QNAME = `${IDENT}(?:\\s*\\.\\s*${IDENT}){0,2}`;

/** Extract metadata (issue keys, owner, file marker, free-text notes) from leading comments. */
function readAnnotations(comments) {
  const issueKeys = new Set();
  let owner = null;
  let file = null;
  let author = null;
  const notes = [];
  for (const c of comments) {
    for (const k of c.match(ISSUE_KEY_RE) || []) issueKeys.add(k);
    const own = /^(?:@?owner|owned by|data owner)\s*[:=]?\s*(.+)$/i.exec(c);
    if (own) { owner = own[1].trim(); continue; }
    const fm = /^(?:file|migration|filename)\s*[:=]\s*(.+)$/i.exec(c);
    if (fm) { file = fm[1].trim(); continue; }
    const au = /^(?:author|by)\s*[:=]\s*(.+)$/i.exec(c);
    if (au) { author = au[1].trim(); continue; }
    if (/^\S+\.sql$/i.test(c)) { file = c.trim(); continue; }
    const text = c.replace(ISSUE_KEY_RE, '').replace(/^[\s:,-]+|[\s:,-]+$/g, '');
    if (text && !text.startsWith('!')) notes.push(text);
  }
  return { issueKeys: [...issueKeys], owner, file, author, note: notes.join(' ').slice(0, 500) || null };
}

/* ------------------------------------------------------------------ */
/* Catalog mutation helpers                                            */
/* ------------------------------------------------------------------ */

function emptyCatalog() {
  return { tables: {}, views: {}, history: [], stats: { statements: 0, understood: 0, skipped: 0 } };
}

function ensureTable(cat, nm) {
  if (!cat.tables[nm.key]) {
    cat.tables[nm.key] = {
      key: nm.key, name: nm.name, schema: nm.schema,
      columns: [], primaryKey: [], foreignKeys: [], indexes: [],
      comment: null, owner: null, issueKeys: [], createdIn: null,
    };
  }
  return cat.tables[nm.key];
}

function findColumn(t, name) {
  return t.columns.find((c) => c.name === name.toLowerCase());
}

const COL_STOP = /\s+(?:NOT\s+NULL|NULL|PRIMARY\s+KEY|REFERENCES|DEFAULT|UNIQUE|CHECK|CONSTRAINT|GENERATED|AUTO_INCREMENT|AUTOINCREMENT|IDENTITY|COMMENT|COLLATE|ON\s+UPDATE|CHARACTER\s+SET|UNSIGNED\s+(?=NOT|NULL|DEFAULT|PRIMARY|AUTO)|ENCODE)\b/i;

/** Read a balanced (...) group that starts at s[0]. Returns the text including parentheses. */
function balanced(s) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth++;
    if (ch === ')') { depth--; if (depth === 0) return s.slice(0, i + 1); }
  }
  return s;
}

/**
 * Read the expression after DEFAULT: a string, a parenthesised expression, or a word with an
 * optional call (gen_random_uuid(), nextval('seq')) and an optional ::cast. The old regex
 * stopped at the first ")" and broke on DEFAULT (random()).
 */
function readDefault(tail) {
  const m = /\bDEFAULT\s+/i.exec(tail);
  if (!m) return null;
  const s = tail.slice(m.index + m[0].length);
  let out = '';
  if (s[0] === "'") {
    const str = /^'(?:[^']|'')*'/.exec(s);
    out = str ? str[0] : s.split(/\s/)[0];
  } else if (s[0] === '(') {
    out = balanced(s);
  } else {
    const w = /^[^\s,()]+/.exec(s);
    out = w ? w[0] : '';
    if (s[out.length] === '(') out += balanced(s.slice(out.length));
  }
  const cast = /^(?:::[\w. ]+?(?:\([^)]*\))?(?:\[\])?)(?=\s|,|$)/.exec(s.slice(out.length));
  if (cast) out += cast[0];
  return out || null;
}

/** Parse "name type [constraints...]" into a column object (+ inline FK if present). */
function parseColumnDef(def) {
  const m = new RegExp(`^(${IDENT})\\s+([\\s\\S]*)$`).exec(def.trim());
  if (!m) return null;
  const name = unquote(m[1]).toLowerCase();
  const rest = m[2];
  const stop = rest.search(COL_STOP);
  const type = (stop === -1 ? rest : rest.slice(0, stop)).trim().replace(/\s+/g, ' ');
  const tail = stop === -1 ? '' : rest.slice(stop);
  const col = {
    name,
    type: type || 'unknown',
    nullable: !/\bNOT\s+NULL\b/i.test(tail) && !/\bPRIMARY\s+KEY\b/i.test(tail),
    primaryKey: /\bPRIMARY\s+KEY\b/i.test(tail),
    unique: /\bUNIQUE\b/i.test(tail),
    default: null,
    comment: null,
  };
  const d = readDefault(tail);
  if (d) col.default = d;
  const cm = /\bCOMMENT\s+(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")/i.exec(tail);
  if (cm) col.comment = (cm[1] ?? cm[2]).replace(/''/g, "'");
  let fk = null;
  const r = new RegExp(`\\bREFERENCES\\s+(${QNAME})\\s*(\\([^)]*\\))?`, 'i').exec(tail);
  if (r) {
    const ref = normName(r[1]);
    fk = { columns: [name], refTable: ref.key, refColumns: r[2] ? colList(r[2]) : [], name: null, onDelete: (/\bON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION|SET\s+DEFAULT)/i.exec(tail) || [])[1] || null };
  }
  return { col, fk };
}

/** Parse a table-level constraint (PRIMARY KEY / FOREIGN KEY / UNIQUE / INDEX). */
function parseTableConstraint(t, item) {
  let s = item.trim();
  let cname = null;
  const c = new RegExp(`^CONSTRAINT\\s+(${IDENT})\\s+`, 'i').exec(s);
  if (c) { cname = unquote(c[1]); s = s.slice(c[0].length); }

  if (/^PRIMARY\s+KEY/i.test(s)) {
    const p = readParens(s);
    if (p) {
      t.primaryKey = colList(p.inner);
      for (const cn of t.primaryKey) { const col = findColumn(t, cn); if (col) { col.primaryKey = true; col.nullable = false; } }
    }
    return true;
  }
  if (/^FOREIGN\s+KEY/i.test(s)) {
    const p = readParens(s);
    const r = new RegExp(`REFERENCES\\s+(${QNAME})\\s*(\\([^)]*\\))?`, 'i').exec(s);
    if (p && r) {
      t.foreignKeys.push({
        name: cname, columns: colList(p.inner), refTable: normName(r[1]).key,
        refColumns: r[2] ? colList(r[2]) : [],
        onDelete: (/\bON\s+DELETE\s+(CASCADE|SET\s+NULL|RESTRICT|NO\s+ACTION|SET\s+DEFAULT)/i.exec(s) || [])[1] || null,
      });
    }
    return true;
  }
  if (/^UNIQUE\b/i.test(s) || /^(?:UNIQUE\s+)?(?:KEY|INDEX)\b/i.test(s) || /^FULLTEXT\b/i.test(s)) {
    const p = readParens(s);
    if (p) t.indexes.push({ name: cname || (new RegExp(`^(?:UNIQUE\\s+)?(?:KEY|INDEX)\\s+(${IDENT})`, 'i').exec(s) || [])[1] || null, columns: colList(p.inner), unique: /^UNIQUE/i.test(s) });
    return true;
  }
  if (/^(CHECK|EXCLUDE|LIKE|PERIOD)\b/i.test(s)) return true;
  return false;
}

/** Collect table names referenced by a SELECT (FROM / JOIN clauses). */
function tablesInSelect(sql) {
  const found = new Set();
  const re = new RegExp(`\\b(?:FROM|JOIN)\\s+(${QNAME})`, 'gi');
  let m;
  while ((m = re.exec(sql))) {
    const nm = normName(m[1]);
    if (nm.name && !['select', 'lateral', 'unnest', 'generate_series'].includes(nm.name)) found.add(nm.key);
  }
  return [...found];
}

/* ------------------------------------------------------------------ */
/* Dependencies between objects (used for CASCADE and for the review)  */
/* ------------------------------------------------------------------ */

const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Words that can follow a table name in FROM/JOIN without being an alias. */
const ALIAS_STOP = 'ON|USING|WHERE|GROUP|ORDER|HAVING|LIMIT|OFFSET|UNION|INTERSECT|EXCEPT|JOIN|INNER|LEFT|RIGHT|FULL|CROSS|NATURAL|LATERAL|WINDOW|FETCH|FOR|TABLESAMPLE|WITH';

/** Map every name a view's SQL uses for a table (its name, key and alias) to the catalog key. */
function viewAliases(sql) {
  const map = new Map();
  const re = new RegExp(`\\b(?:FROM|JOIN)\\s+(${QNAME})(?:\\s+(?:AS\\s+)?(?!(?:${ALIAS_STOP})\\b)(${IDENT}))?`, 'gi');
  let m;
  while ((m = re.exec(sql))) {
    const nm = normName(m[1]);
    map.set(nm.name, nm.key);
    map.set(nm.key, nm.key);
    if (m[2]) map.set(unquote(m[2]).toLowerCase(), nm.key);
  }
  return map;
}

/**
 * Does this view read the column `col` of table `tableKey`?
 * Uses the view's SQL: a qualified reference (p.amount_cents) counts only when the alias is that
 * table, a bare reference counts only when no other joined table has a column of that name, and
 * SELECT * / alias.* count as reading every column. Without this a join that reads orders.id and
 * payments.order_id would be reported as reading payments.id too.
 */
function viewReadsColumn(cat, view, tableKey, col) {
  if (!view || !(view.dependsOn || []).includes(tableKey)) return false;
  const sql = String(view.sql || '').replace(/'(?:[^']|'')*'/g, "''").replace(/["`]/g, '').replace(/\s+/g, ' ');
  const aliases = viewAliases(sql);
  const c = String(col).toLowerCase();
  const cre = escRe(c);
  let m;
  const qual = new RegExp(`(?<![\\w$])([\\w$]+)\\s*\\.\\s*(?:${cre})(?![\\w$])`, 'gi');
  while ((m = qual.exec(sql))) if (aliases.get(m[1].toLowerCase()) === tableKey) return true;
  const bare = new RegExp(`(?<![\\w$.])(?<!\\bAS\\s)${cre}(?![\\w$(.])`, 'i');
  if (bare.test(sql)) {
    const holders = view.dependsOn.filter((k) => cat.tables?.[k]?.columns.some((x) => x.name === c));
    if (holders.length ? holders.length === 1 && holders[0] === tableKey : view.dependsOn.length === 1) return true;
  }
  const star = /(?:^|[\s,])(?:([\w$]+)\s*\.\s*)?\*\s*(?:,|\bFROM\b)/gi;
  while ((m = star.exec(sql))) {
    if (!m[1] || aliases.get(m[1].toLowerCase()) === tableKey) return true;
  }
  return false;
}

/**
 * What depends on a table, view or column right now. `views` are direct readers, `allViews` adds
 * the views that read those views (what CASCADE would drop), `fks` are foreign keys in other
 * tables that point at it (at the column, when one is given).
 */
function dependentsOf(cat, key, column) {
  const views = [];
  for (const v of Object.values(cat.views || {})) {
    if (v.key === key || !(v.dependsOn || []).includes(key)) continue;
    if (column && !viewReadsColumn(cat, v, key, column)) continue;
    views.push(v.key);
  }
  const allViews = [...views];
  for (let i = 0; i < allViews.length; i++) {
    for (const v of Object.values(cat.views || {})) {
      if (!allViews.includes(v.key) && (v.dependsOn || []).includes(allViews[i])) allViews.push(v.key);
    }
  }
  const fks = [];
  for (const other of Object.values(cat.tables || {})) {
    if (other.key === key) continue;
    for (const fk of other.foreignKeys || []) {
      if (fk.refTable !== key) continue;
      if (column) {
        const target = fk.refColumns?.length ? fk.refColumns : cat.tables[key]?.primaryKey || [];
        if (!target.includes(column)) continue;
      }
      fks.push({ table: other.key, refTable: key, columns: [...fk.columns], refColumns: [...(fk.refColumns || [])], name: fk.name || null });
    }
  }
  return { views, allViews, fks };
}

/** "varchar (255)" and "VARCHAR(255)" compare equal after this. */
function normType(t) {
  return String(t || '').trim().replace(/\s+/g, ' ').replace(/\s*\(\s*/g, '(').replace(/\s*,\s*/g, ', ').replace(/\s*\)/g, ')');
}

/* ------------------------------------------------------------------ */
/* Statement handlers                                                  */
/* ------------------------------------------------------------------ */

// Postgres types that come with an implicit sequence default (and NOT NULL).
const SERIAL_RE = /^(?:small|big)?serial[248]?$/i;
// Defaults that are evaluated per row: adding a column with one rewrites the table.
const VOLATILE_RE = /\b(?:random|gen_random_uuid|gen_random_bytes|uuid_generate_v\w*|clock_timestamp|timeofday|nextval|txid_current)\s*\(/i;

/**
 * Record a change in the history. `extra` holds facts the migration review needs (CASCADE,
 * CONCURRENTLY, NOT VALID, whether the table already existed...). They are kept in the per-call
 * statement facts, not in the stored history, so catalogs do not grow.
 */
function record(cat, ctx, entry, extra = {}) {
  const seq = cat.history.length + 1;
  cat.history.push({
    seq,
    file: ctx.file,
    issueKeys: [...ctx.ann.issueKeys],
    author: ctx.ann.author,
    note: ctx.ann.note,
    stmt: ctx.stmt,
    ...(ctx.at ? { at: ctx.at } : {}),
    ...entry,
  });
  ctx.facts.entries.push({ ...entry, seq, ...extra });
}

/** Owner rules: CREATE sets it, ALTER only fills a missing one, a re-created table keeps its old one. */
function applyTableAnnotations(t, ctx, creating) {
  if (ctx.ann.owner && (creating || !t.owner)) t.owner = ctx.ann.owner;
  for (const k of ctx.ann.issueKeys) if (!t.issueKeys.includes(k)) t.issueKeys.push(k);
}

function handleCreateTable(cat, sql, ctx) {
  const head = new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMPORARY\\s+|TEMP\\s+|UNLOGGED\\s+)?TABLE\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${QNAME})`, 'i').exec(sql);
  if (!head) return false;
  const nm = normName(head[2]);
  // CREATE TABLE IF NOT EXISTS on an existing table does nothing (Postgres only prints a notice).
  if (head[1] && cat.tables[nm.key]) return true;
  const isNew = !cat.tables[nm.key];
  const p = readParens(sql, head[0].length);
  const t = ensureTable(cat, nm);
  if (isNew) {
    // Dropped and re-created in the same run: the new table keeps the old owner unless annotated.
    const was = ctx.run.droppedTables.get(nm.key);
    if (was && !ctx.ann.owner) t.owner = was.owner;
  }
  ctx.run.created.add(nm.key);
  if (!p) {
    // CREATE TABLE x AS SELECT ...
    applyTableAnnotations(t, ctx, true);
    record(cat, ctx, { kind: 'create_table', table: nm.key, detail: `Created table ${nm.key} (as select)` });
    return true;
  }
  // Re-creating a table replaces its definition.
  t.columns = []; t.primaryKey = []; t.foreignKeys = []; t.indexes = [];
  for (const item of splitTopLevel(p.inner)) {
    if (parseTableConstraint(t, item)) continue;
    const parsed = parseColumnDef(item);
    if (!parsed) continue;
    t.columns.push(parsed.col);
    if (parsed.col.primaryKey && !t.primaryKey.includes(parsed.col.name)) t.primaryKey.push(parsed.col.name);
    if (parsed.fk) t.foreignKeys.push(parsed.fk);
  }
  const tail = sql.slice(p.end);
  const tc = /\bCOMMENT\s*=?\s*(?:'((?:[^']|'')*)'|"((?:[^"]|"")*)")/i.exec(tail);
  if (tc) t.comment = (tc[1] ?? tc[2]).replace(/''/g, "'");
  t.createdIn = ctx.file || t.createdIn;
  applyTableAnnotations(t, ctx, true);
  record(cat, ctx, { kind: 'create_table', table: nm.key, detail: `Created table ${nm.key} with ${t.columns.length} columns` });
  return true;
}

/** Remove views (and foreign keys) that CASCADE takes with the dropped object. */
function applyCascade(cat, ctx, deps, why) {
  for (const vk of deps.allViews) {
    const v = cat.views[vk];
    if (!v) continue;
    ctx.run.droppedViews.set(vk, { owner: v.owner || null, issueKeys: v.issueKeys || [] });
    ctx.run.createdViews.delete(vk);
    delete cat.views[vk];
    record(cat, ctx, { kind: 'drop_view', table: vk, detail: `Dropped ${v.materialized ? 'materialized ' : ''}view ${vk} (CASCADE from ${why})` }, { cascaded: true });
  }
  for (const f of deps.fks) {
    const other = cat.tables[f.table];
    if (!other) continue;
    other.foreignKeys = other.foreignKeys.filter((x) => !(x.refTable === f.refTable && x.columns.join() === f.columns.join() && (x.name || null) === f.name));
    record(cat, ctx, { kind: 'drop_constraint', table: f.table, detail: `Dropped foreign key on ${f.table}(${f.columns.join(', ')}) (CASCADE from ${why})` }, { cascaded: true });
  }
}

/** Actions of ALTER TABLE that change nothing the catalog models. They are understood, just not recorded. */
const IGNORED_ALTER = /^(?:OWNER\s+TO|ENABLE|DISABLE|FORCE|NO\s+FORCE|CLUSTER|SET\s+(?:\(|WITHOUT|TABLESPACE|SCHEMA|LOGGED|UNLOGGED|ACCESS)|RESET|REPLICA\s+IDENTITY|ENGINE\s*=|AUTO_INCREMENT\s*=|ALGORITHM\s*=|LOCK\s*=|ROW_FORMAT|DEFAULT\s+CHARSET|CONVERT\s+TO|COMMENT\s*=|INHERIT|NO\s+INHERIT)/i;

function handleAlterTable(cat, sql, ctx) {
  const head = new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QNAME})\\s+`, 'i').exec(sql);
  if (!head) return false;
  const nm = normName(head[1]);
  const body = sql.slice(head[0].length);
  const existedBefore = !ctx.run.created.has(nm.key);

  // ALTER TABLE a RENAME TO b
  const rn = new RegExp(`^RENAME\\s+TO\\s+(${QNAME})`, 'i').exec(body.trim());
  if (rn) { renameTable(cat, nm.key, normName(rn[1]), ctx); return true; }

  const t = ensureTable(cat, nm);
  applyTableAnnotations(t, ctx, false);
  for (const action of splitTopLevel(body)) {
    const a = action.trim();
    let m;
    if ((m = new RegExp(`^ADD\\s+(?:CONSTRAINT\\s+(${IDENT})\\s+)?CHECK\\s*\\(`, 'i').exec(a))) {
      // CHECK (col IS NOT NULL) lets a later SET NOT NULL skip its table scan once it is validated.
      const p = readParens(a);
      const notValid = /\bNOT\s+VALID\b/i.test(a);
      const nn = p && new RegExp(`^\\s*(${IDENT})\\s+IS\\s+NOT\\s+NULL\\s*$`, 'i').exec(p.inner);
      if (m[1] && nn) ctx.run.checks.set(unquote(m[1]), { table: nm.key, column: unquote(nn[1]).toLowerCase(), validated: !notValid });
      record(cat, ctx, { kind: 'add_constraint', table: nm.key, detail: `Added CHECK constraint on ${nm.key}: ${a.slice(0, 100)}` }, { notValid, existedBefore });
      continue;
    }
    if ((m = new RegExp(`^VALIDATE\\s+CONSTRAINT\\s+(${IDENT})`, 'i').exec(a))) {
      const chk = ctx.run.checks.get(unquote(m[1]));
      if (chk) chk.validated = true;
      continue;
    }
    if ((m = new RegExp(`^ADD\\s+(?:CONSTRAINT\\s+${IDENT}\\s+)?(?:PRIMARY\\s+KEY|FOREIGN\\s+KEY|UNIQUE|INDEX|KEY)`, 'i').exec(a))) {
      const before = t.foreignKeys.length;
      parseTableConstraint(t, a.replace(/^ADD\s+/i, ''));
      const isFk = t.foreignKeys.length > before;
      const fk = isFk ? t.foreignKeys[t.foreignKeys.length - 1] : null;
      const notValid = /\bNOT\s+VALID\b/i.test(a);
      record(cat, ctx, isFk
        ? { kind: 'add_foreign_key', table: nm.key, column: fk.columns[0], detail: `Added foreign key ${nm.key}(${fk.columns.join(', ')}) → ${fk.refTable}` }
        : { kind: 'add_constraint', table: nm.key, detail: `Added constraint on ${nm.key}: ${a.slice(4, 120)}` },
      { notValid, existedBefore, refTable: fk ? fk.refTable : undefined });
      continue;
    }
    if ((m = new RegExp(`^ADD\\s+(?:COLUMN\\s+)?(IF\\s+NOT\\s+EXISTS\\s+)?([\\s\\S]+)$`, 'i').exec(a))) {
      const parsed = parseColumnDef(m[2].replace(/\s+(?:FIRST|AFTER\s+\S+)\s*$/i, ''));
      if (parsed) {
        const existing = findColumn(t, parsed.col.name);
        if (m[1] && existing) continue; // ADD COLUMN IF NOT EXISTS on an existing column does nothing
        const raw = m[2];
        const serial = SERIAL_RE.test(parsed.col.type);
        const identity = /\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/i.test(raw);
        const stored = /\bGENERATED\s+ALWAYS\s+AS\s*\(/i.test(raw) && /\bSTORED\b/i.test(raw);
        const autoInc = /\bAUTO_INCREMENT\b/i.test(raw);
        if (existing) Object.assign(existing, parsed.col); else t.columns.push(parsed.col);
        if (parsed.fk) t.foreignKeys.push(parsed.fk);
        record(cat, ctx, { kind: 'add_column', table: nm.key, column: parsed.col.name, detail: `Added column ${nm.key}.${parsed.col.name} ${parsed.col.type}${parsed.col.nullable ? '' : ' NOT NULL'}` }, {
          existedBefore,
          notNull: !parsed.col.nullable || serial || identity,
          hasDefault: parsed.col.default !== null || serial || identity || stored || autoInc,
          defaultExpr: parsed.col.default,
          // Serial, identity and stored generated columns are filled per row, so they rewrite the table too.
          volatileDefault: !!(parsed.col.default && VOLATILE_RE.test(parsed.col.default)) || serial || identity || stored,
          type: parsed.col.type,
        });
      }
      continue;
    }
    if ((m = new RegExp(`^DROP\\s+(?:COLUMN\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(a)) && !/^DROP\s+(CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN)/i.test(a)) {
      const cn = unquote(m[1]).toLowerCase();
      const cascade = /\sCASCADE\s*$/i.test(a);
      const deps = dependentsOf(cat, nm.key, cn);
      t.columns = t.columns.filter((c) => c.name !== cn);
      t.foreignKeys = t.foreignKeys.filter((f) => !f.columns.includes(cn));
      record(cat, ctx, { kind: 'drop_column', table: nm.key, column: cn, detail: `Dropped column ${nm.key}.${cn}` }, { cascade, dependents: deps, existedBefore });
      if (cascade) applyCascade(cat, ctx, deps, `${nm.key}.${cn}`);
      continue;
    }
    if ((m = new RegExp(`^DROP\\s+(?:CONSTRAINT|FOREIGN\\s+KEY)\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(a))) {
      const cn = unquote(m[1]);
      t.foreignKeys = t.foreignKeys.filter((f) => f.name !== cn);
      record(cat, ctx, { kind: 'drop_constraint', table: nm.key, detail: `Dropped constraint ${cn} on ${nm.key}` }, { existedBefore });
      continue;
    }
    if ((m = new RegExp(`^RENAME\\s+(?:COLUMN\\s+)?(${IDENT})\\s+TO\\s+(${IDENT})`, 'i').exec(a))) {
      const from = unquote(m[1]).toLowerCase();
      const to = unquote(m[2]).toLowerCase();
      const deps = dependentsOf(cat, nm.key, from);
      renameColumn(cat, t, from, to);
      record(cat, ctx, { kind: 'rename_column', table: nm.key, column: to, detail: `Renamed column ${nm.key}.${from} → ${to}`, previousName: from }, { dependents: deps, existedBefore });
      continue;
    }
    // MySQL: CHANGE [COLUMN] old new type... / MODIFY [COLUMN] name type...
    if ((m = new RegExp(`^CHANGE\\s+(?:COLUMN\\s+)?(${IDENT})\\s+([\\s\\S]+)$`, 'i').exec(a))) {
      const from = unquote(m[1]).toLowerCase();
      const parsed = parseColumnDef(m[2]);
      if (parsed) {
        const old = findColumn(t, from);
        const fromType = old ? normType(old.type) : undefined;
        const deps = dependentsOf(cat, nm.key, from);
        const renamed = from !== parsed.col.name;
        if (renamed) renameColumn(cat, t, from, parsed.col.name);
        const col = findColumn(t, parsed.col.name);
        if (col) Object.assign(col, parsed.col); else t.columns.push(parsed.col);
        const toType = normType(parsed.col.type);
        const typeChanged = !!fromType && fromType.toLowerCase() !== toType.toLowerCase();
        record(cat, ctx, {
          kind: renamed ? 'rename_column' : 'alter_column', table: nm.key, column: parsed.col.name,
          detail: `Changed column ${nm.key}.${from} → ${parsed.col.name} ${parsed.col.type}`, previousName: renamed ? from : undefined,
          ...(typeChanged ? { op: 'type', fromType, toType } : renamed ? {} : { op: 'other' }),
        }, { dependents: deps, existedBefore, via: 'CHANGE' });
      }
      continue;
    }
    if ((m = new RegExp(`^MODIFY\\s+(?:COLUMN\\s+)?([\\s\\S]+)$`, 'i').exec(a))) {
      const parsed = parseColumnDef(m[1]);
      if (parsed) {
        const old = findColumn(t, parsed.col.name);
        const fromType = old ? normType(old.type) : undefined;
        const toType = normType(parsed.col.type);
        const deps = dependentsOf(cat, nm.key, parsed.col.name);
        let op = 'other';
        if (fromType && fromType.toLowerCase() !== toType.toLowerCase()) op = 'type';
        else if (old && old.nullable && !parsed.col.nullable) op = 'set_not_null';
        else if (old && !old.nullable && parsed.col.nullable) op = 'drop_not_null';
        if (old) Object.assign(old, parsed.col); else t.columns.push(parsed.col);
        record(cat, ctx, {
          kind: 'alter_column', table: nm.key, column: parsed.col.name,
          detail: `Modified column ${nm.key}.${parsed.col.name} → ${parsed.col.type}`,
          op, ...(op === 'type' ? { fromType, toType } : {}),
        }, { dependents: deps, existedBefore, via: 'MODIFY' });
      }
      continue;
    }
    if ((m = new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?(${IDENT})\\s+([\\s\\S]+)$`, 'i').exec(a))) {
      const cn = unquote(m[1]).toLowerCase();
      const what = m[2].trim();
      const col = findColumn(t, cn);
      let detail = `Altered column ${nm.key}.${cn}: ${what.slice(0, 80)}`;
      const entry = { op: 'other' };
      const extra = { existedBefore };
      let tm;
      if ((tm = /^(?:SET\s+DATA\s+)?TYPE\s+([\s\S]+?)(?:\s+(?:USING|COLLATE)\b[\s\S]*)?$/i.exec(what))) {
        const toType = normType(tm[1]);
        entry.op = 'type';
        entry.fromType = col ? normType(col.type) : undefined;
        entry.toType = toType;
        extra.dependents = dependentsOf(cat, nm.key, cn);
        extra.outboundFks = t.foreignKeys.filter((f) => f.columns.includes(cn)).map((f) => ({ columns: [...f.columns], refTable: f.refTable, refColumns: [...(f.refColumns || [])] }));
        extra.using = /\bUSING\b/i.test(what);
        if (col) col.type = toType;
        detail = `Changed type of ${nm.key}.${cn} to ${toType}`;
      } else if (/^SET\s+NOT\s+NULL/i.test(what)) {
        entry.op = 'set_not_null';
        extra.skipsScan = [...ctx.run.checks.values()].some((c) => c.validated && c.table === nm.key && c.column === cn);
        if (col) col.nullable = false;
        detail = `Made ${nm.key}.${cn} NOT NULL`;
      } else if (/^DROP\s+NOT\s+NULL/i.test(what)) { entry.op = 'drop_not_null'; if (col) col.nullable = true; detail = `Made ${nm.key}.${cn} nullable`; }
      else if ((tm = /^SET\s+DEFAULT\s+(.+)$/i.exec(what))) {
        entry.op = 'set_default';
        if (col) col.default = tm[1].trim();
        detail = `Set default of ${nm.key}.${cn} to ${tm[1].trim()}`;
      } else if (/^DROP\s+DEFAULT/i.test(what)) { entry.op = 'drop_default'; if (col) col.default = null; detail = `Removed the default of ${nm.key}.${cn}`; }
      record(cat, ctx, { kind: 'alter_column', table: nm.key, column: cn, detail, ...entry }, extra);
      continue;
    }
    if (!IGNORED_ALTER.test(a)) ctx.facts.unrecognised.push(a.slice(0, 120));
  }
  return true;
}

function renameColumn(cat, t, from, to) {
  const col = findColumn(t, from);
  if (col) { col.name = to; col.previousNames = [...(col.previousNames || []), from]; }
  t.primaryKey = t.primaryKey.map((c) => (c === from ? to : c));
  for (const fk of t.foreignKeys) fk.columns = fk.columns.map((c) => (c === from ? to : c));
  for (const ix of t.indexes) ix.columns = ix.columns.map((c) => (c === from ? to : c));
  // Foreign keys in other tables that point at this column follow the rename.
  for (const other of Object.values(cat.tables)) {
    for (const fk of other.foreignKeys) {
      if (fk.refTable === t.key) fk.refColumns = fk.refColumns.map((c) => (c === from ? to : c));
    }
  }
}

function renameTable(cat, fromKey, toNm, ctx) {
  const t = cat.tables[fromKey];
  const deps = dependentsOf(cat, fromKey);
  const existedBefore = !ctx.run.created.has(fromKey);
  if (t) {
    delete cat.tables[fromKey];
    t.key = toNm.key; t.name = toNm.name; t.schema = toNm.schema;
    t.previousNames = [...(t.previousNames || []), fromKey];
    cat.tables[toNm.key] = t;
    for (const other of Object.values(cat.tables)) for (const fk of other.foreignKeys) if (fk.refTable === fromKey) fk.refTable = toNm.key;
    for (const v of Object.values(cat.views)) v.dependsOn = v.dependsOn.map((d) => (d === fromKey ? toNm.key : d));
  }
  // A table created earlier in this run is still "new" under its new name.
  if (ctx.run.created.delete(fromKey)) ctx.run.created.add(toNm.key);
  record(cat, ctx, { kind: 'rename_table', table: toNm.key, detail: `Renamed table ${fromKey} → ${toNm.key}`, previousName: fromKey }, { dependents: deps, existedBefore });
}

function handleDropTable(cat, sql, ctx) {
  const m = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(sql);
  if (!m) return false;
  const cascade = /\sCASCADE$/i.test(sql);
  const names = splitTopLevel(m[1]).map((r) => normName(r).key);
  for (const raw of splitTopLevel(m[1])) {
    const nm = normName(raw);
    const t = cat.tables[nm.key];
    // DROP TABLE a, b drops both in one go, so b's foreign key to a does not block it.
    const deps = dependentsOf(cat, nm.key);
    deps.fks = deps.fks.filter((f) => !names.includes(f.table));
    deps.views = deps.views.filter((k) => !names.includes(k));
    deps.allViews = deps.allViews.filter((k) => !names.includes(k));
    const existedBefore = !ctx.run.created.has(nm.key);
    if (t) ctx.run.droppedTables.set(nm.key, { owner: t.owner || null });
    ctx.run.created.delete(nm.key);
    delete cat.tables[nm.key];
    record(cat, ctx, { kind: 'drop_table', table: nm.key, detail: `Dropped table ${nm.key}` }, { cascade, dependents: deps, existedBefore, known: !!t });
    if (cascade) applyCascade(cat, ctx, deps, nm.key);
  }
  return true;
}

function handleCreateIndex(cat, sql, ctx) {
  const m = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?(?:FULLTEXT\\s+|SPATIAL\\s+)?INDEX\\s+(CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})?\\s*ON\\s+(?:ONLY\\s+)?(${QNAME})`, 'i').exec(sql);
  if (!m) return false;
  const nm = normName(m[4]);
  const p = readParens(sql, m[0].length);
  const idx = { name: m[3] ? unquote(m[3]) : null, columns: p ? colList(p.inner) : [], unique: !!m[1] };
  const concurrently = !!m[2];
  // An index on a materialized view belongs to the view; it must not invent a table.
  if (!cat.tables[nm.key] && cat.views[nm.key]) {
    const v = cat.views[nm.key];
    v.indexes = [...(v.indexes || []), idx];
    record(cat, ctx, { kind: 'create_index', table: nm.key, column: idx.columns[0], detail: `Created ${idx.unique ? 'unique ' : ''}index ${idx.name || ''} on view ${nm.key}(${idx.columns.join(', ')})` },
      { concurrently, onView: true, existedBefore: !ctx.run.createdViews.has(nm.key) });
    return true;
  }
  const existedBefore = !ctx.run.created.has(nm.key);
  const t = ensureTable(cat, nm);
  t.indexes.push(idx);
  record(cat, ctx, { kind: 'create_index', table: nm.key, column: idx.columns[0], detail: `Created ${idx.unique ? 'unique ' : ''}index ${idx.name || ''} on ${nm.key}(${idx.columns.join(', ')})` }, { concurrently, existedBefore });
  return true;
}

function handleCreateView(cat, sql, ctx) {
  const m = new RegExp(`^CREATE\\s+(OR\\s+REPLACE\\s+)?(?:ALGORITHM\\s*=\\s*\\w+\\s+)?(?:DEFINER\\s*=\\s*\\S+\\s+)?(?:SQL\\s+SECURITY\\s+\\w+\\s+)?(MATERIALIZED\\s+)?VIEW\\s+(IF\\s+NOT\\s+EXISTS\\s+)?(${QNAME})[\\s\\S]*?\\bAS\\b([\\s\\S]*)$`, 'i').exec(sql);
  if (!m) return false;
  const nm = normName(m[4]);
  const previous = cat.views[nm.key];
  if (m[3] && previous) return true; // IF NOT EXISTS on an existing view does nothing
  const was = ctx.run.droppedViews.get(nm.key);
  // Owner: an explicit comment wins; otherwise a replaced or dropped-and-recreated view keeps its owner.
  const owner = ctx.ann.owner || previous?.owner || was?.owner || null;
  const issueKeys = [...new Set([...(previous?.issueKeys || was?.issueKeys || []), ...ctx.ann.issueKeys])];
  const noData = /\bWITH\s+NO\s+DATA\s*$/i.test(m[5]);
  cat.views[nm.key] = {
    key: nm.key, name: nm.name, materialized: !!m[2], dependsOn: tablesInSelect(m[5]), owner, issueKeys,
    sql: m[5].trim().slice(0, 4000),
    indexes: previous && m[1] ? previous.indexes || [] : [],
    ...(noData ? { populated: false } : {}),
  };
  ctx.run.createdViews.add(nm.key);
  record(cat, ctx, { kind: 'create_view', table: nm.key, detail: `Created ${m[2] ? 'materialized ' : ''}view ${nm.key} over ${cat.views[nm.key].dependsOn.join(', ') || 'unknown tables'}` },
    { orReplace: !!m[1], replacedExisting: !!previous, materialized: !!m[2], noData });
  return true;
}

function handleDropView(cat, sql, ctx) {
  const m = /^DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(sql);
  if (!m) return false;
  const cascade = /\sCASCADE$/i.test(sql);
  const names = splitTopLevel(m[1]).map((r) => normName(r).key);
  for (const raw of splitTopLevel(m[1])) {
    const nm = normName(raw);
    const v = cat.views[nm.key];
    const deps = dependentsOf(cat, nm.key);
    deps.views = deps.views.filter((k) => !names.includes(k));
    deps.allViews = deps.allViews.filter((k) => !names.includes(k));
    const existedBefore = !ctx.run.createdViews.has(nm.key);
    if (v) ctx.run.droppedViews.set(nm.key, { owner: v.owner || null, issueKeys: v.issueKeys || [] });
    ctx.run.createdViews.delete(nm.key);
    delete cat.views[nm.key];
    record(cat, ctx, { kind: 'drop_view', table: nm.key, detail: `Dropped view ${nm.key}` }, { cascade, dependents: deps, existedBefore, known: !!v, materialized: !!v?.materialized });
    if (cascade) applyCascade(cat, ctx, { allViews: deps.allViews, fks: [] }, nm.key);
  }
  return true;
}

function handleComment(cat, sql, ctx) {
  const m = new RegExp(`^COMMENT\\s+ON\\s+(TABLE|COLUMN|(?:MATERIALIZED\\s+)?VIEW)\\s+(${QNAME})\\s+IS\\s+'((?:[^']|'')*)'`, 'i').exec(sql);
  if (!m) return false;
  const text = m[3].replace(/''/g, "'");
  const kind = m[1].toUpperCase();
  const own = /owner\s*[:=]\s*([^;,.]+)/i.exec(text);
  const key = normName(m[2]).key;
  if (kind.endsWith('VIEW') || (kind === 'TABLE' && !cat.tables[key] && cat.views[key])) {
    // COMMENT ON a view: an explicit "owner: Team" transfers it, like for tables.
    const v = cat.views[key];
    if (v) { v.comment = text; if (own) v.owner = own[1].trim(); }
  } else if (kind === 'TABLE') {
    const t = ensureTable(cat, normName(m[2]));
    t.comment = text;
    if (own) t.owner = own[1].trim();
  } else {
    const parts = m[2].split('.');
    const colName = unquote(parts.pop()).toLowerCase();
    const t = ensureTable(cat, normName(parts.join('.')));
    const col = findColumn(t, colName);
    if (col) col.comment = text;
  }
  for (const k of text.match(ISSUE_KEY_RE) || []) ctx.ann.issueKeys.push(k);
  return true;
}

function handleRenameTableMySql(cat, sql, ctx) {
  const m = /^RENAME\s+TABLE\s+([\s\S]+)$/i.exec(sql);
  if (!m) return false;
  for (const pair of splitTopLevel(m[1])) {
    const pm = new RegExp(`^(${QNAME})\\s+TO\\s+(${QNAME})$`, 'i').exec(pair.trim());
    if (pm) renameTable(cat, normName(pm[1]).key, normName(pm[2]), ctx);
  }
  return true;
}

/** REFRESH MATERIALIZED VIEW reloads data only: understood, but nothing in the catalog changes. */
function handleRefresh(cat, sql, ctx) {
  const m = new RegExp(`^REFRESH\\s+MATERIALIZED\\s+VIEW\\s+(?:CONCURRENTLY\\s+)?(${QNAME})`, 'i').exec(sql);
  if (!m) return false;
  ctx.facts.refresh = normName(m[1]).key;
  return true;
}

const HANDLERS = [handleCreateTable, handleAlterTable, handleDropTable, handleCreateIndex, handleCreateView, handleDropView, handleComment, handleRenameTableMySql, handleRefresh];

/** Transaction control and session settings: they apply nothing, but their comments belong to the next statement. */
const CONTROL_RE = /^(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK|END|SAVEPOINT|RELEASE|SET|USE)\b/i;

function hasMysqlSignal(sql) {
  const s = sql.replace(/'(?:[^']|'')*'/g, "''");
  return /`/.test(s) || /\bENGINE\s*=/i.test(s) || /\bAUTO_INCREMENT\b/i.test(s) || /\bUNSIGNED\b/i.test(s)
    || /^RENAME\s+TABLE\b/i.test(s) || /^ALTER\s+TABLE\b[\s\S]*?\b(?:MODIFY|CHANGE)\s+(?:COLUMN\s+)?\S/i.test(s);
}

/**
 * Parse SQL text and apply it to a catalog.
 * @param {string} text     SQL (schema dump or migrations)
 * @param {object} [base]   existing catalog to apply the statements on top of (append mode); never mutated
 * @param {object} [opts]
 * @param {string}   [opts.source]            label of where the SQL came from (default file name)
 * @param {string}   [opts.at]                ISO time stamped on every history entry this call records
 * @param {string[]} [opts.defaultIssueKeys]  keys for statements whose own comments carry none
 * @param {function} [opts.onStatement]       called before each statement with { index, sql, ann, file, catalog }
 *
 * The returned catalog also carries a non-enumerable `stmtFacts` array (never stored): one record per
 * statement with the transaction state, the entries it produced and what depends on what it touched.
 */
function parseSql(text, base, opts = {}) {
  const cat = base ? JSON.parse(JSON.stringify(base)) : emptyCatalog();
  cat.stats = cat.stats || { statements: 0, understood: 0, skipped: 0 };
  cat.history = cat.history || [];
  cat.tables = cat.tables || {};
  cat.views = cat.views || {};
  let currentFile = opts.source || null;
  const skippedSamples = [];
  const defaultKeys = (opts.defaultIssueKeys || []).map((k) => String(k).trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(k));
  const run = {
    created: new Set(), createdViews: new Set(), droppedTables: new Map(), droppedViews: new Map(),
    checks: new Map(), inTxn: false, mysql: false,
  };
  const stmtFacts = [];
  Object.defineProperty(cat, 'stmtFacts', { value: stmtFacts, enumerable: false, configurable: true, writable: true });
  let carried = []; // comments from transaction-control statements, waiting for the next real statement
  let index = 0;

  for (const stmt of splitStatements(String(text || ''))) {
    const sql = stmt.sql.replace(/\s+/g, ' ').trim();
    const control = CONTROL_RE.test(sql);
    const comments = [...carried, ...stmt.comments];
    carried = control ? comments : [];
    const ann = readAnnotations(comments);
    // Keys from the branch or PR title apply only to statements that carry no key of their own.
    if (!ann.issueKeys.length && defaultKeys.length) ann.issueKeys = [...defaultKeys];
    if (ann.file) currentFile = ann.file;
    const facts = { index, file: currentFile, issueKeys: [...ann.issueKeys], sql: sql.slice(0, 400), understood: false, control, inTransaction: run.inTxn, entries: [], unrecognised: [], refresh: null };
    stmtFacts.push(facts);
    const ctx = { ann, file: currentFile, stmt: index, at: opts.at || null, run, facts };
    if (typeof opts.onStatement === 'function') {
      // A broken callback must not break the import.
      try { opts.onStatement({ index, sql, ann, file: currentFile, catalog: cat }); } catch (e) { /* ignored */ }
    }
    cat.stats.statements++;
    if (hasMysqlSignal(sql)) run.mysql = true;
    let ok = false;
    if (control) {
      ok = true;
      if (/^(?:BEGIN|START\s+TRANSACTION)\b/i.test(sql)) run.inTxn = true;
      else if (/^(?:COMMIT|ROLLBACK|END)\b/i.test(sql) && !/^ROLLBACK\s+TO\b/i.test(sql)) run.inTxn = false;
    } else {
      for (const h of HANDLERS) {
        try {
          if (h(cat, sql, ctx)) { ok = true; break; }
        } catch (e) {
          // A malformed statement must not break the rest of the import.
          ok = false;
          break;
        }
      }
    }
    facts.understood = ok;
    if (ok) cat.stats.understood++;
    else {
      cat.stats.skipped++;
      if (skippedSamples.length < 5 && !/^(INSERT|UPDATE|DELETE|SELECT|GRANT|REVOKE|LOCK|UNLOCK|ANALYZE|VACUUM|\))/i.test(sql)) {
        skippedSamples.push(sql.slice(0, 100));
      }
    }
    index++;
  }
  cat.skippedSamples = skippedSamples;
  cat.dialect = run.mysql ? 'mysql' : base?.dialect || 'postgres';
  return cat;
}

module.exports = { parseSql, splitStatements, splitTopLevel, normName, emptyCatalog, ISSUE_KEY_RE, viewReadsColumn, dependentsOf, normType };
