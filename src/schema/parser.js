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
  const d = /\bDEFAULT\s+('(?:[^']|'')*'|\([^)]*\)|[^\s,]+(?:\([^)]*\))?)/i.exec(tail);
  if (d) col.default = d[1];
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
/* Statement handlers                                                  */
/* ------------------------------------------------------------------ */

function record(cat, ctx, entry) {
  cat.history.push({
    seq: cat.history.length + 1,
    file: ctx.file,
    issueKeys: ctx.ann.issueKeys,
    author: ctx.ann.author,
    note: ctx.ann.note,
    ...entry,
  });
}

function handleCreateTable(cat, sql, ctx) {
  const head = new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:GLOBAL|LOCAL)\\s+)?(?:TEMPORARY\\s+|TEMP\\s+|UNLOGGED\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QNAME})`, 'i').exec(sql);
  if (!head) return false;
  const nm = normName(head[1]);
  const p = readParens(sql, head[0].length);
  if (!p) {
    // CREATE TABLE x AS SELECT ...
    const t = ensureTable(cat, nm);
    record(cat, ctx, { kind: 'create_table', table: nm.key, detail: `Created table ${nm.key} (as select)` });
    applyTableAnnotations(t, ctx);
    return true;
  }
  const t = ensureTable(cat, nm);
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
  applyTableAnnotations(t, ctx);
  record(cat, ctx, { kind: 'create_table', table: nm.key, detail: `Created table ${nm.key} with ${t.columns.length} columns` });
  return true;
}

function applyTableAnnotations(t, ctx) {
  if (ctx.ann.owner) t.owner = ctx.ann.owner;
  for (const k of ctx.ann.issueKeys) if (!t.issueKeys.includes(k)) t.issueKeys.push(k);
}

function handleAlterTable(cat, sql, ctx) {
  const head = new RegExp(`^ALTER\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:ONLY\\s+)?(${QNAME})\\s+`, 'i').exec(sql);
  if (!head) return false;
  const nm = normName(head[1]);
  const body = sql.slice(head[0].length);

  // ALTER TABLE a RENAME TO b
  const rn = new RegExp(`^RENAME\\s+TO\\s+(${QNAME})`, 'i').exec(body.trim());
  if (rn) { renameTable(cat, nm.key, normName(rn[1]), ctx); return true; }

  const t = ensureTable(cat, nm);
  applyTableAnnotations(t, ctx);
  for (const action of splitTopLevel(body)) {
    const a = action.trim();
    let m;
    if ((m = new RegExp(`^ADD\\s+(?:CONSTRAINT\\s+${IDENT}\\s+)?(?:PRIMARY\\s+KEY|FOREIGN\\s+KEY|UNIQUE|INDEX|KEY)`, 'i').exec(a))) {
      const before = t.foreignKeys.length;
      parseTableConstraint(t, a.replace(/^ADD\s+/i, ''));
      const isFk = t.foreignKeys.length > before;
      const fk = isFk ? t.foreignKeys[t.foreignKeys.length - 1] : null;
      record(cat, ctx, isFk
        ? { kind: 'add_foreign_key', table: nm.key, column: fk.columns[0], detail: `Added foreign key ${nm.key}(${fk.columns.join(', ')}) → ${fk.refTable}` }
        : { kind: 'add_constraint', table: nm.key, detail: `Added constraint on ${nm.key}: ${a.slice(4, 120)}` });
      continue;
    }
    if ((m = new RegExp(`^ADD\\s+(?:COLUMN\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?([\\s\\S]+)$`, 'i').exec(a))) {
      const parsed = parseColumnDef(m[1].replace(/\s+(?:FIRST|AFTER\s+\S+)\s*$/i, ''));
      if (parsed) {
        const existing = findColumn(t, parsed.col.name);
        if (existing) Object.assign(existing, parsed.col); else t.columns.push(parsed.col);
        if (parsed.fk) t.foreignKeys.push(parsed.fk);
        record(cat, ctx, { kind: 'add_column', table: nm.key, column: parsed.col.name, detail: `Added column ${nm.key}.${parsed.col.name} ${parsed.col.type}${parsed.col.nullable ? '' : ' NOT NULL'}` });
      }
      continue;
    }
    if ((m = new RegExp(`^DROP\\s+(?:COLUMN\\s+)?(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(a)) && !/^DROP\s+(CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN)/i.test(a)) {
      const cn = unquote(m[1]).toLowerCase();
      t.columns = t.columns.filter((c) => c.name !== cn);
      t.foreignKeys = t.foreignKeys.filter((f) => !f.columns.includes(cn));
      record(cat, ctx, { kind: 'drop_column', table: nm.key, column: cn, detail: `Dropped column ${nm.key}.${cn}` });
      continue;
    }
    if ((m = new RegExp(`^DROP\\s+(?:CONSTRAINT|FOREIGN\\s+KEY)\\s+(?:IF\\s+EXISTS\\s+)?(${IDENT})`, 'i').exec(a))) {
      const cn = unquote(m[1]);
      t.foreignKeys = t.foreignKeys.filter((f) => f.name !== cn);
      record(cat, ctx, { kind: 'drop_constraint', table: nm.key, detail: `Dropped constraint ${cn} on ${nm.key}` });
      continue;
    }
    if ((m = new RegExp(`^RENAME\\s+(?:COLUMN\\s+)?(${IDENT})\\s+TO\\s+(${IDENT})`, 'i').exec(a))) {
      const from = unquote(m[1]).toLowerCase();
      const to = unquote(m[2]).toLowerCase();
      renameColumn(cat, t, from, to);
      record(cat, ctx, { kind: 'rename_column', table: nm.key, column: to, detail: `Renamed column ${nm.key}.${from} → ${to}`, previousName: from });
      continue;
    }
    // MySQL: CHANGE [COLUMN] old new type... / MODIFY [COLUMN] name type...
    if ((m = new RegExp(`^CHANGE\\s+(?:COLUMN\\s+)?(${IDENT})\\s+([\\s\\S]+)$`, 'i').exec(a))) {
      const from = unquote(m[1]).toLowerCase();
      const parsed = parseColumnDef(m[2]);
      if (parsed) {
        if (from !== parsed.col.name) renameColumn(cat, t, from, parsed.col.name);
        const col = findColumn(t, parsed.col.name);
        if (col) Object.assign(col, parsed.col); else t.columns.push(parsed.col);
        record(cat, ctx, { kind: from !== parsed.col.name ? 'rename_column' : 'alter_column', table: nm.key, column: parsed.col.name, detail: `Changed column ${nm.key}.${from} → ${parsed.col.name} ${parsed.col.type}`, previousName: from !== parsed.col.name ? from : undefined });
      }
      continue;
    }
    if ((m = new RegExp(`^MODIFY\\s+(?:COLUMN\\s+)?([\\s\\S]+)$`, 'i').exec(a))) {
      const parsed = parseColumnDef(m[1]);
      if (parsed) {
        const col = findColumn(t, parsed.col.name);
        if (col) Object.assign(col, parsed.col); else t.columns.push(parsed.col);
        record(cat, ctx, { kind: 'alter_column', table: nm.key, column: parsed.col.name, detail: `Modified column ${nm.key}.${parsed.col.name} → ${parsed.col.type}` });
      }
      continue;
    }
    if ((m = new RegExp(`^ALTER\\s+(?:COLUMN\\s+)?(${IDENT})\\s+([\\s\\S]+)$`, 'i').exec(a))) {
      const cn = unquote(m[1]).toLowerCase();
      const what = m[2].trim();
      const col = findColumn(t, cn);
      let detail = `Altered column ${nm.key}.${cn}: ${what.slice(0, 80)}`;
      let tm;
      if ((tm = /^(?:SET\s+DATA\s+)?TYPE\s+([^\s]+(?:\s*\([^)]*\))?)/i.exec(what))) { if (col) col.type = tm[1]; detail = `Changed type of ${nm.key}.${cn} to ${tm[1]}`; }
      else if (/^SET\s+NOT\s+NULL/i.test(what)) { if (col) col.nullable = false; detail = `Made ${nm.key}.${cn} NOT NULL`; }
      else if (/^DROP\s+NOT\s+NULL/i.test(what)) { if (col) col.nullable = true; detail = `Made ${nm.key}.${cn} nullable`; }
      else if ((tm = /^SET\s+DEFAULT\s+(.+)$/i.exec(what))) { if (col) col.default = tm[1].trim(); detail = `Set default of ${nm.key}.${cn} to ${tm[1].trim()}`; }
      record(cat, ctx, { kind: 'alter_column', table: nm.key, column: cn, detail });
      continue;
    }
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
  if (t) {
    delete cat.tables[fromKey];
    t.key = toNm.key; t.name = toNm.name; t.schema = toNm.schema;
    t.previousNames = [...(t.previousNames || []), fromKey];
    cat.tables[toNm.key] = t;
    for (const other of Object.values(cat.tables)) for (const fk of other.foreignKeys) if (fk.refTable === fromKey) fk.refTable = toNm.key;
    for (const v of Object.values(cat.views)) v.dependsOn = v.dependsOn.map((d) => (d === fromKey ? toNm.key : d));
  }
  record(cat, ctx, { kind: 'rename_table', table: toNm.key, detail: `Renamed table ${fromKey} → ${toNm.key}`, previousName: fromKey });
}

function handleDropTable(cat, sql, ctx) {
  const m = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(sql);
  if (!m) return false;
  for (const raw of splitTopLevel(m[1])) {
    const nm = normName(raw);
    delete cat.tables[nm.key];
    record(cat, ctx, { kind: 'drop_table', table: nm.key, detail: `Dropped table ${nm.key}` });
  }
  return true;
}

function handleCreateIndex(cat, sql, ctx) {
  const m = new RegExp(`^CREATE\\s+(UNIQUE\\s+)?(?:FULLTEXT\\s+|SPATIAL\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})?\\s*ON\\s+(?:ONLY\\s+)?(${QNAME})`, 'i').exec(sql);
  if (!m) return false;
  const nm = normName(m[3]);
  const t = ensureTable(cat, nm);
  const p = readParens(sql, m[0].length);
  const idx = { name: m[2] ? unquote(m[2]) : null, columns: p ? colList(p.inner) : [], unique: !!m[1] };
  t.indexes.push(idx);
  record(cat, ctx, { kind: 'create_index', table: nm.key, column: idx.columns[0], detail: `Created ${idx.unique ? 'unique ' : ''}index ${idx.name || ''} on ${nm.key}(${idx.columns.join(', ')})` });
  return true;
}

function handleCreateView(cat, sql, ctx) {
  const m = new RegExp(`^CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:ALGORITHM\\s*=\\s*\\w+\\s+)?(?:DEFINER\\s*=\\s*\\S+\\s+)?(?:SQL\\s+SECURITY\\s+\\w+\\s+)?(MATERIALIZED\\s+)?VIEW\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${QNAME})[\\s\\S]*?\\bAS\\b([\\s\\S]*)$`, 'i').exec(sql);
  if (!m) return false;
  const nm = normName(m[2]);
  cat.views[nm.key] = { key: nm.key, name: nm.name, materialized: !!m[1], dependsOn: tablesInSelect(m[3]), owner: ctx.ann.owner, issueKeys: ctx.ann.issueKeys, sql: m[3].trim().slice(0, 4000) };
  record(cat, ctx, { kind: 'create_view', table: nm.key, detail: `Created ${m[1] ? 'materialized ' : ''}view ${nm.key} over ${cat.views[nm.key].dependsOn.join(', ') || 'unknown tables'}` });
  return true;
}

function handleDropView(cat, sql, ctx) {
  const m = /^DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?([\s\S]+?)(?:\s+(?:CASCADE|RESTRICT))?$/i.exec(sql);
  if (!m) return false;
  for (const raw of splitTopLevel(m[1])) {
    const nm = normName(raw);
    delete cat.views[nm.key];
    record(cat, ctx, { kind: 'drop_view', table: nm.key, detail: `Dropped view ${nm.key}` });
  }
  return true;
}

function handleComment(cat, sql, ctx) {
  const m = new RegExp(`^COMMENT\\s+ON\\s+(TABLE|COLUMN)\\s+(${QNAME})\\s+IS\\s+'((?:[^']|'')*)'`, 'i').exec(sql);
  if (!m) return false;
  const text = m[3].replace(/''/g, "'");
  if (m[1].toUpperCase() === 'TABLE') {
    const t = ensureTable(cat, normName(m[2]));
    t.comment = text;
    const own = /owner\s*[:=]\s*([^;,.]+)/i.exec(text);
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

const HANDLERS = [handleCreateTable, handleAlterTable, handleDropTable, handleCreateIndex, handleCreateView, handleDropView, handleComment, handleRenameTableMySql];

/**
 * Parse SQL text and apply it to a catalog.
 * @param {string} text     SQL (schema dump or migrations)
 * @param {object} [base]   existing catalog to apply the statements on top of (append mode)
 * @param {object} [opts]   { source: label for where the SQL came from }
 */
function parseSql(text, base, opts = {}) {
  const cat = base ? JSON.parse(JSON.stringify(base)) : emptyCatalog();
  cat.stats = cat.stats || { statements: 0, understood: 0, skipped: 0 };
  let currentFile = opts.source || null;
  const skippedSamples = [];

  for (const stmt of splitStatements(String(text || ''))) {
    const ann = readAnnotations(stmt.comments);
    if (ann.file) currentFile = ann.file;
    const ctx = { ann, file: currentFile };
    const sql = stmt.sql.replace(/\s+/g, ' ').trim();
    cat.stats.statements++;
    let ok = false;
    for (const h of HANDLERS) {
      try {
        if (h(cat, sql, ctx)) { ok = true; break; }
      } catch (e) {
        // A malformed statement must not break the rest of the import.
        ok = false;
        break;
      }
    }
    if (ok) cat.stats.understood++;
    else {
      cat.stats.skipped++;
      if (skippedSamples.length < 5 && !/^(SET|BEGIN|COMMIT|START|USE|INSERT|UPDATE|DELETE|SELECT|GRANT|REVOKE|LOCK|UNLOCK|ANALYZE|VACUUM|\\)/i.test(sql)) {
        skippedSamples.push(sql.slice(0, 100));
      }
    }
  }
  cat.skippedSamples = skippedSamples;
  return cat;
}

module.exports = { parseSql, splitStatements, splitTopLevel, normName, emptyCatalog, ISSUE_KEY_RE };
