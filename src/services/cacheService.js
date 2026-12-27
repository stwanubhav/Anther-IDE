'use strict';

const crypto = require('crypto');
const { getDb, getSetting } = require('../db');
const { estimateTextTokens } = require('../utils/tokens');

function isCacheEnabled() {
  return getSetting('cache.enabled', 'true') === 'true';
}

function getCacheTtlHours() {
  return Math.max(1, Math.min(720, Number(getSetting('cache.ttl_hours', '24')) || 24));
}

function getCacheMaxEntries() {
  return Math.max(20, Math.min(5000, Number(getSetting('cache.max_entries', '500')) || 500));
}

function buildCacheKey({ providerId = '', modelId = '', operation = 'ask', systemPrompt = '', messages = [], temperature = 0.2 }) {
  const hash = crypto.createHash('sha256');
  hash.update(JSON.stringify({
    v: 1,
    providerId,
    modelId,
    operation,
    sysHash: crypto.createHash('sha256').update(String(systemPrompt || '')).digest('hex'),
    messages,
    temperature: Number(temperature ?? 0.2).toFixed(2),
  }));
  return hash.digest('hex');
}

function pruneCache(db) {
  db.prepare("DELETE FROM response_cache WHERE expires_at <= datetime('now')").run();
  const max = getCacheMaxEntries();
  const countRow = db.prepare('SELECT COUNT(*) as c FROM response_cache').get();
  if ((countRow?.c || 0) > max) {
    db.prepare(`
      DELETE FROM response_cache WHERE cache_key IN (
        SELECT cache_key FROM response_cache
        ORDER BY COALESCE(last_hit_at, created_at) ASC
        LIMIT ?
      )
    `).run(countRow.c - max);
  }
}

function lookupCache(cacheKey) {
  if (!isCacheEnabled() || !cacheKey) return null;
  const db = getDb();
  const row = db.prepare("SELECT * FROM response_cache WHERE cache_key=? AND expires_at > datetime('now')").get(cacheKey);
  if (!row) return null;
  const addSaved = (row.prompt_tokens || 0) + (row.completion_tokens || 0);
  db.prepare(`
    UPDATE response_cache
    SET hits = hits + 1, saved_tokens = saved_tokens + ?, last_hit_at = datetime('now')
    WHERE cache_key = ?
  `).run(addSaved, cacheKey);
  return { ...row, hits: (row.hits || 0) + 1, saved_tokens: (row.saved_tokens || 0) + addSaved, hit_saved_tokens: addSaved };
}

function storeCache({ cacheKey, providerId = '', modelId = '', operation = 'ask', promptPreview = '', responseText = '', reasoningText = '', promptTokens = 0, completionTokens = 0 }) {
  if (!isCacheEnabled() || !cacheKey || !String(responseText || '').trim()) return false;
  const db = getDb();
  const ttlHours = getCacheTtlHours();
  db.prepare(`
    INSERT INTO response_cache (cache_key, provider_id, model_id, operation, prompt_preview, response_text, reasoning_text, prompt_tokens, completion_tokens, saved_tokens, hits, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, datetime('now', ?))
    ON CONFLICT(cache_key) DO UPDATE SET
      response_text = excluded.response_text,
      reasoning_text = excluded.reasoning_text,
      prompt_tokens = excluded.prompt_tokens,
      completion_tokens = excluded.completion_tokens,
      expires_at = excluded.expires_at
  `).run(
    cacheKey, providerId || '', modelId || '', operation || 'ask',
    String(promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 140),
    String(responseText || ''), String(reasoningText || ''),
    Math.round(promptTokens || 0), Math.round(completionTokens || 0),
    `+${ttlHours} hours`
  );
  pruneCache(db);
  return true;
}

function getCacheStats({ limit = 40 } = {}) {
  const db = getDb();
  db.prepare("DELETE FROM response_cache WHERE expires_at <= datetime('now')").run();
  const agg = db.prepare(`
    SELECT
      COUNT(*) as entry_count,
      COALESCE(SUM(hits), 0) as total_hits,
      COALESCE(SUM(saved_tokens), 0) as total_saved_tokens,
      COALESCE(SUM(prompt_tokens + completion_tokens), 0) as cached_payload_tokens
    FROM response_cache
  `).get();
  const entries = db.prepare(`
    SELECT cache_key, provider_id, model_id, operation, prompt_preview, prompt_tokens, completion_tokens, saved_tokens, hits, created_at, last_hit_at, expires_at
    FROM response_cache
    ORDER BY COALESCE(last_hit_at, created_at) DESC
    LIMIT ?
  `).all(limit);
  return {
    enabled: isCacheEnabled(),
    ttl_hours: getCacheTtlHours(),
    max_entries: getCacheMaxEntries(),
    dedupe_tool_reads: getSetting('optimizer.dedupe_tool_reads', 'true') === 'true',
    entry_count: agg?.entry_count || 0,
    total_hits: agg?.total_hits || 0,
    total_saved_tokens: agg?.total_saved_tokens || 0,
    cached_payload_tokens: agg?.cached_payload_tokens || 0,
    entries,
  };
}

function clearCache() {
  const res = getDb().prepare('DELETE FROM response_cache').run();
  return { cleared: true, deleted: res.changes || 0 };
}

function deleteCacheEntry(cacheKey) {
  const res = getDb().prepare('DELETE FROM response_cache WHERE cache_key=?').run(cacheKey);
  return { deleted: Boolean(res.changes) };
}

/**
 * Deduplicates repeated identical `read_file` tool outputs in conversation history!
 * Keeps ONLY the newest copy of an identical file output and replaces older duplicates
 * with a compact pointer, saving thousands of prompt tokens across long agent loops.
 */
function compressMessagesForCache(messages = []) {
  if (getSetting('optimizer.dedupe_tool_reads', 'true') !== 'true') {
    return { messages, savedTokens: 0, dedupedCount: 0 };
  }
  const seenHashes = new Set();
  let savedTokens = 0;
  let dedupedCount = 0;
  const out = new Array(messages.length);

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 360) {
      const hash = crypto.createHash('sha1').update(`${m.name || ''}:${m.content}`).digest('hex');
      if (seenHashes.has(hash)) {
        const firstLine = (m.content.split('\n')[0] || m.name || 'tool output').slice(0, 90);
        const replacement = `[Deduplicated earlier ${m.name || 'tool'} output — identical copy kept newer in context: "${firstLine}" (${m.content.length} chars saved)]`;
        savedTokens += Math.max(0, estimateTextTokens(m.content) - estimateTextTokens(replacement));
        dedupedCount++;
        out[i] = { ...m, content: replacement };
        continue;
      }
      seenHashes.add(hash);
    }
    out[i] = m;
  }
  return { messages: out, savedTokens, dedupedCount };
}

module.exports = {
  isCacheEnabled,
  buildCacheKey,
  lookupCache,
  storeCache,
  getCacheStats,
  clearCache,
  deleteCacheEntry,
  compressMessagesForCache,
};
