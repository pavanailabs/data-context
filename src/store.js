/**
 * Catalog persistence in Forge Key-Value Storage.
 *
 * KVS values are limited in size (~240 KiB), so the catalog JSON is split into
 * fixed-size string chunks: `catalog:meta` holds the chunk count and a summary,
 * `catalog:chunk:<n>` hold the data. Each installation has its own storage.
 */
const crypto = require('node:crypto');
const { kvs } = require('@forge/kvs');

const CHUNK = 200 * 1024;
// A proposal holds one migration (a few statements). 200 KiB of SQL plus its small JSON
// wrapper stays well inside the ~240 KiB KVS value limit.
const MAX_PROPOSAL_SQL = 200 * 1024;

async function saveCatalog(catalog) {
  const json = JSON.stringify(catalog);
  const chunks = Math.max(1, Math.ceil(json.length / CHUNK));
  const old = await kvs.get('catalog:meta');
  for (let i = 0; i < chunks; i++) {
    await kvs.set(`catalog:chunk:${i}`, json.slice(i * CHUNK, (i + 1) * CHUNK));
  }
  // Remove chunks left over from a previous, larger catalog.
  for (let i = chunks; i < (old?.chunks || 0); i++) await kvs.delete(`catalog:chunk:${i}`);
  await kvs.set('catalog:meta', {
    chunks,
    updatedAt: catalog.updatedAt,
    sources: catalog.sources || [],
    tableCount: Object.keys(catalog.tables || {}).length,
    viewCount: Object.keys(catalog.views || {}).length,
  });
}

/** @returns {Promise<object|null>} the stored catalog, or null when nothing has been imported yet */
async function loadCatalog() {
  const meta = await kvs.get('catalog:meta');
  if (!meta) return null;
  let json = '';
  for (let i = 0; i < meta.chunks; i++) json += (await kvs.get(`catalog:chunk:${i}`)) || '';
  try {
    return JSON.parse(json);
  } catch (e) {
    console.error('[store] catalog is corrupt', e);
    return null;
  }
}

async function clearCatalog() {
  const meta = await kvs.get('catalog:meta');
  for (let i = 0; i < (meta?.chunks || 0); i++) await kvs.delete(`catalog:chunk:${i}`);
  await kvs.delete('catalog:meta');
}

/* ------------------------------------------------------------------ */
/* Proposals: a migration attached to one Jira work item               */
/* ------------------------------------------------------------------ */

const proposalKey = (issueKey) => `proposal:${String(issueKey).toUpperCase()}`;
const sqlBytes = (sql) => Buffer.byteLength(String(sql || ''), 'utf8');

/** @returns {Promise<{issueKey,sql,source,via,at}|null>} */
async function getProposal(issueKey) {
  return (await kvs.get(proposalKey(issueKey))) || null;
}

/**
 * Store a proposal. Only the five fields below are kept, so a caller can never smuggle
 * extra data (such as a computed review, which must be recomputed per viewer) into storage.
 */
async function setProposal(proposal) {
  if (sqlBytes(proposal.sql) > MAX_PROPOSAL_SQL) {
    const err = new Error(`The migration is too large to attach (${Math.round(sqlBytes(proposal.sql) / 1024)} KiB; the limit is ${MAX_PROPOSAL_SQL / 1024} KiB).`);
    err.code = 'TOO_LARGE';
    throw err;
  }
  const { issueKey, sql, source, via, at } = proposal;
  const stored = { issueKey: String(issueKey).toUpperCase(), sql: String(sql), source: source || null, via: via || null, at };
  await kvs.set(proposalKey(issueKey), stored);
  return stored;
}

async function deleteProposal(issueKey) {
  await kvs.delete(proposalKey(issueKey));
}

/* ------------------------------------------------------------------ */
/* CI connector: token hash and last push                              */
/* ------------------------------------------------------------------ */

/** SHA-256 (hex) of a CI token. Only the hash is ever stored. */
const hashToken = (token) => crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');

// Secret storage (kvs 2.x): values written with setSecret can only be read back by the app.
async function setCiTokenHash(hash) {
  await kvs.setSecret('ci:tokenHash', hash);
}

async function getCiTokenHash() {
  return (await kvs.getSecret('ci:tokenHash')) || null;
}

/**
 * Record the outcome of the latest CI push. Deliberately a fixed set of fields: no SQL, no
 * branch name, no PR title (those can carry confidential text).
 */
async function setLastPush({ at, mode, files, status }) {
  await kvs.set('ci:lastPush', { at, mode: mode || null, files: Number(files) || 0, status });
}

async function getLastPush() {
  return (await kvs.get('ci:lastPush')) || null;
}

module.exports = {
  saveCatalog, loadCatalog, clearCatalog,
  getProposal, setProposal, deleteProposal, MAX_PROPOSAL_SQL,
  hashToken, setCiTokenHash, getCiTokenHash, setLastPush, getLastPush,
};
