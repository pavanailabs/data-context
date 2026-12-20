/**
 * CI connector: a Forge web trigger that CI calls when a migration changes.
 *
 * Request:  POST with `Authorization: Bearer <token>` and a JSON body
 *           { mode: 'propose' | 'append', files: [{ name, sql }], branch?, title?, issueKey? }
 * Response: one of the fixed static responses declared in manifest.yml under the
 *           `ci-webtrigger` module. The handler returns only `{ outputKey }`, so nothing from
 *           Jira (or from the request) can leave Atlassian through this endpoint.
 *
 * Web trigger URLs are public and carry no Atlassian user, so:
 *  - every request must present the token an admin created on the Data Context page (only its
 *    SHA-256 hash is stored, and it is compared in constant time);
 *  - nothing here may act "as a user". CI is a trusted caller of the service functions.
 *
 * Request shape (Forge docs, "Web trigger events"): { method, path, userPath, headers, body,
 * queryParameters }. `body` is a string; header values are arrays of strings and the casing
 * is whatever the caller sent, so headers are looked up case-insensitively.
 */
const crypto = require('node:crypto');
const { importSql, proposeMigration, clearProposal } = require('./service');
const { getCiTokenHash, hashToken, setLastPush, loadCatalog } = require('./store');
const { runAs } = require('./atlassian');

const MAX_BODY = 2 * 1024 * 1024; // 2 MB: well under the platform's payload limit
const MAX_FILES = 200;
const MAX_KEYS = 10;
const ISSUE_KEY_RE = /\b[A-Z][A-Z0-9]{1,9}-\d{1,6}\b/g;

// Output keys: each must match an `outputs[].key` in the manifest.
const OUT = { ok: 'accepted', bad: 'bad-request', unauthorized: 'unauthorized', tooLarge: 'too-large', error: 'error' };

/** First value of a header, whatever its casing, whether it arrived as an array or a string. */
function header(headers, name) {
  for (const [k, v] of Object.entries(headers || {})) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
  }
  return '';
}

/** True when the request carries the current CI token. Constant-time on the hash. */
async function isAuthorised(req) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(header(req.headers, 'authorization'));
  const stored = await getCiTokenHash();
  if (!m || !stored) return false;
  // Both sides are SHA-256 digests, so the buffers have the same length by construction;
  // a malformed stored value (wrong length) simply fails closed.
  const given = Buffer.from(hashToken(m[1]), 'hex');
  const expected = Buffer.from(String(stored), 'hex');
  return expected.length === given.length && crypto.timingSafeEqual(given, expected);
}

/**
 * Jira keys, in order: the explicit issueKey, else those in the branch name, else those in the title.
 * Branch names are often lower case ("plat-123-bigint"), so a branch is matched without regard
 * to case when it has no upper-case key; Jira keys themselves are always upper case.
 */
function extractIssueKeys({ issueKey, branch, title }) {
  const pick = (text) => {
    const s = String(text || '');
    const exact = s.match(ISSUE_KEY_RE) || [];
    const found = exact.length ? exact : (s.match(/\b[a-z][a-z0-9]{1,9}-\d{1,6}\b/gi) || []).map((k) => k.toUpperCase());
    return [...new Set(found)];
  };
  const explicit = String(issueKey || '').trim().toUpperCase();
  if (/^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(explicit)) return [explicit];
  const fromBranch = pick(branch);
  if (fromBranch.length) return fromBranch.slice(0, MAX_KEYS);
  return pick(title).slice(0, MAX_KEYS);
}

// One-line file name without its directory ("db/migrations/006_x.sql" → "006_x.sql"): history shows
// the migration file, and a newline in a name could otherwise inject SQL after the marker.
const cleanName = (name, max) => String(name || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().split(/[\\/]/).pop().trim().slice(0, max) || 'migration.sql';

/**
 * Validate the parsed body and build the SQL. Each file gets a `-- file: <name>` marker so the
 * history shows the migration file. Names are flattened to one line: a newline in a name
 * would otherwise let a caller inject extra SQL after the marker.
 */
function buildSql(files) {
  if (!Array.isArray(files) || !files.length || files.length > MAX_FILES) return null;
  const parts = [];
  for (const f of files) {
    if (!f || typeof f.sql !== 'string' || !f.sql.trim()) return null;
    const name = cleanName(f.name, 200);
    // A final statement without a semicolon gets one, so it cannot run into the next file. A file
    // that already ends with ";" is left as is, so the proposal shown on the work item reads as written.
    const text = f.sql.replace(/\s+$/, '');
    parts.push(`-- file: ${name}\n${text}\n${text.endsWith(';') ? '' : ';\n'}`);
  }
  return parts.join('\n');
}

/** Authenticate, then run the request. Unauthenticated calls are not recorded: anyone can send them. */
async function handle(req) {
  if (!(await isAuthorised(req))) return { outputKey: OUT.unauthorized };
  return run(typeof req.body === 'string' ? req.body : '');
}

// Runs an authorised request and records its outcome as `lastPush` (fixed fields only).
async function run(raw) {
  let mode = null;
  let files = 0;
  let outputKey;
  try {
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY) {
      outputKey = OUT.tooLarge;
    } else {
      outputKey = await handleBody(raw, (m, n) => { mode = m; files = n; });
    }
  } catch (e) {
    // Log the error type only: messages can quote the SQL, branch or title, which may be confidential.
    console.error('[ci] push failed:', (e && (e.code || e.name)) || 'unknown error');
    outputKey = OUT.error;
  }
  await setLastPush({ at: new Date().toISOString(), mode, files, status: outputKey }).catch((e) => console.warn('[ci] could not record lastPush', e.message));
  return { outputKey };
}

async function handleBody(raw, note) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch (e) {
    return OUT.bad;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return OUT.bad;
  const mode = body.mode;
  if (mode !== 'propose' && mode !== 'append') return OUT.bad;
  const sql = buildSql(body.files);
  if (!sql) return OUT.bad;
  note(mode, body.files.length);

  const keys = extractIssueKeys(body);
  const names = body.files.map((f) => cleanName(f.name, 80)).join(', ');
  const source = `CI: ${names}`.slice(0, 200);

  if (mode === 'propose') {
    // A proposal belongs to one work item, so without a key there is nowhere to attach it.
    if (!keys.length) return OUT.bad;
    // The work item already shows "via CI", so the proposal's source is just the file names.
    const r = await proposeMigration({ issueKey: keys[0], sql, source: names.slice(0, 200), via: 'ci' });
    if (r.error) return r.code === 'too_large' ? OUT.tooLarge : r.code === 'bad_request' ? OUT.bad : OUT.error;
    return OUT.ok;
  }

  // append: the migration has merged, so it becomes part of the catalog (trusted caller).
  // Pipelines retry, and a merge can be re-run: a migration file already in the catalog's history
  // is not appended again, so a repeated push changes nothing.
  const catalog = await loadCatalog();
  const seen = new Set((catalog?.history || []).map((h) => h.file).filter(Boolean));
  const fresh = body.files.filter((f) => !seen.has(cleanName(f.name, 200)));
  if (!fresh.length) {
    await Promise.all(keys.map((k) => clearProposal(k)));
    return OUT.ok;
  }
  const r = await importSql({ sql: buildSql(fresh), mode: 'append', source, trusted: true, defaultIssueKeys: keys });
  if (r.error) return OUT.bad;
  // The migration is now in the catalog, so any proposal for these work items is obsolete.
  await Promise.all(keys.map((k) => clearProposal(k)));
  return OUT.ok;
}

/** Web trigger entry point (manifest: function fn-ci, handler ci.handler). */
exports.handler = async (req) => {
  try {
    // No Atlassian user is attached to web trigger calls.
    return await runAs(null, () => handle(req || {}));
  } catch (e) {
    console.error('[ci] unexpected failure:', (e && (e.code || e.name)) || 'unknown error');
    return { outputKey: OUT.error };
  }
};

exports.extractIssueKeys = extractIssueKeys;
exports.buildSql = buildSql;
