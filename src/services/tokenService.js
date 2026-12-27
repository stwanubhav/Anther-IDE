'use strict';

const crypto = require('crypto');
const { getDb, getSetting } = require('../db');
const { estimateCostUsd } = require('../utils/tokens');
const cacheService = require('./cacheService');

function recordTokenUsage({
  conversationId = null, messageId = null, providerId = null, providerName = '',
  modelId = '', operation = 'chat', promptTokens = 0, completionTokens = 0,
  reasoningTokens = 0, cachedTokens = 0, savedTokensEstimate = 0,
  isEstimated = false, latencyMs = 0, toolCallsCount = 0, customPricing = null,
}) {
  const db = getDb();
  const totalTokens = Number(promptTokens) + Number(completionTokens) + Number(reasoningTokens);
  const cost = estimateCostUsd(modelId, promptTokens, completionTokens, cachedTokens, customPricing);
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO token_usage (
      id, conversation_id, message_id, provider_id, provider_name, model_id,
      operation, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens,
      total_tokens, estimated_cost_usd, saved_tokens_estimate, is_estimated,
      latency_ms, tool_calls_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, conversationId, messageId, providerId, providerName || '', modelId || '',
    operation, Math.round(promptTokens), Math.round(completionTokens),
    Math.round(reasoningTokens), Math.round(cachedTokens), Math.round(totalTokens),
    cost, Math.round(savedTokensEstimate), isEstimated ? 1 : 0,
    Math.round(latencyMs), Math.round(toolCallsCount)
  );
  if (conversationId) {
    db.prepare(`
      UPDATE conversations
      SET total_prompt_tokens = total_prompt_tokens + ?,
          total_completion_tokens = total_completion_tokens + ?,
          total_reasoning_tokens = total_reasoning_tokens + ?,
          total_cached_tokens = total_cached_tokens + ?,
          total_cost_usd = total_cost_usd + ?,
          updated_at = datetime('now')
      WHERE id = ?
    `).run(Math.round(promptTokens), Math.round(completionTokens), Math.round(reasoningTokens), Math.round(cachedTokens), cost, conversationId);
  }
  return { id, totalTokens, cost };
}

function getTokenAnalytics({ days = 30, conversationId = null } = {}) {
  const db = getDb();
  const cutoff = `-${Math.max(1, Number(days) || 30)} days`;
  const params = [cutoff];
  let where = `WHERE created_at >= datetime('now', ?)`;
  if (conversationId) { where += ' AND conversation_id = ?'; params.push(conversationId); }

  const summary = db.prepare(`
    SELECT
      COUNT(*) as requests,
      COALESCE(SUM(prompt_tokens), 0) as prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) as completion_tokens,
      COALESCE(SUM(reasoning_tokens), 0) as reasoning_tokens,
      COALESCE(SUM(cached_tokens), 0) as cached_tokens,
      COALESCE(SUM(total_tokens), 0) as total_tokens,
      COALESCE(SUM(estimated_cost_usd), 0) as total_cost_usd,
      COALESCE(SUM(saved_tokens_estimate), 0) as saved_tokens_estimate,
      COALESCE(AVG(latency_ms), 0) as avg_latency_ms,
      COALESCE(SUM(tool_calls_count), 0) as total_tool_calls
    FROM token_usage ${where}
  `).get(...params);

  const byModel = db.prepare(`
    SELECT COALESCE(provider_name, provider_id, 'unknown') as provider_name,
           COALESCE(model_id, 'unknown') as model_id, COUNT(*) as requests,
           SUM(prompt_tokens) as prompt_tokens, SUM(completion_tokens) as completion_tokens,
           SUM(reasoning_tokens) as reasoning_tokens, SUM(cached_tokens) as cached_tokens,
           SUM(total_tokens) as total_tokens, SUM(estimated_cost_usd) as cost_usd,
           AVG(latency_ms) as avg_latency_ms
    FROM token_usage ${where} GROUP BY provider_name, model_id ORDER BY total_tokens DESC LIMIT 20
  `).all(...params);

  const byDay = db.prepare(`
    SELECT substr(created_at, 1, 10) as day, COUNT(*) as requests,
           SUM(prompt_tokens) as prompt_tokens, SUM(completion_tokens) as completion_tokens,
           SUM(total_tokens) as total_tokens, SUM(saved_tokens_estimate) as saved_tokens,
           SUM(estimated_cost_usd) as cost_usd
    FROM token_usage ${where} GROUP BY substr(created_at, 1, 10) ORDER BY day ASC
  `).all(...params);

  const optimizationConfig = {
    auto_compact: getSetting('optimizer.auto_compact', 'true') === 'true',
    compact_threshold_pct: Number(getSetting('optimizer.compact_threshold_pct', '65')),
    recent_messages_keep: Number(getSetting('optimizer.recent_messages_keep', '10')),
    memory_token_budget: Number(getSetting('optimizer.memory_token_budget', '700')),
    tool_output_char_limit: Number(getSetting('optimizer.tool_output_char_limit', '10000')),
    lazy_skill_loading: getSetting('optimizer.lazy_skill_loading', 'true') === 'true',
    prompt_cache_hints: getSetting('optimizer.prompt_cache_hints', 'true') === 'true',
    dedupe_tool_reads: getSetting('optimizer.dedupe_tool_reads', 'true') === 'true',
    max_history_images: Number(getSetting('optimizer.max_history_images', '4')),
  };

  const cache = cacheService.getCacheStats({ limit: 30 });
  const totalSavedAll = (summary.saved_tokens_estimate || 0) + (cache.total_saved_tokens || 0);
  const savingsPct = summary.total_tokens + totalSavedAll > 0
    ? Math.round((totalSavedAll / (summary.total_tokens + totalSavedAll)) * 100)
    : 0;
  const cacheHitRatePct = (summary.requests + cache.total_hits) > 0
    ? Math.round((cache.total_hits / (summary.requests + cache.total_hits)) * 100)
    : 0;

  return {
    summary: { ...summary, saved_tokens_estimate: totalSavedAll, savings_pct: savingsPct, cache_hit_rate_pct: cacheHitRatePct },
    byModel,
    byDay,
    optimizationConfig,
    cache,
  };
}

module.exports = { recordTokenUsage, getTokenAnalytics };
