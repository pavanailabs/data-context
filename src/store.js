/**
 * Catalog persistence in Forge Key-Value Storage.
 *
 * KVS values are limited in size (~240 KiB), so the catalog JSON is split into
 * fixed-size string chunks: `catalog:meta` holds the chunk count and a summary,
 * `catalog:chunk:<n>` hold the data. Each installation has its own storage.
 */
const { kvs } = require('@forge/kvs');

const CHUNK = 200 * 1024;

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

module.exports = { saveCatalog, loadCatalog, clearCatalog };
