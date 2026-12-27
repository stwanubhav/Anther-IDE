'use strict';

const express = require('express');
const { getTokenAnalytics } = require('../services/tokenService');
const cacheService = require('../services/cacheService');
const { getDb, setSetting } = require('../db');

const router = express.Router();

router.get('/analytics', (req, res) => {
  res.json(getTokenAnalytics({ days: Number(req.query.days) || 30, conversationId: req.query.conversationId || null }));
});

router.get('/cache', (req, res) => {
  res.json(cacheService.getCacheStats({ limit: Number(req.query.limit) || 50 }));
});

router.put('/cache/config', (req, res) => {
  const b = req.body || {};
  if (b.enabled !== undefined) setSetting('cache.enabled', b.enabled ? 'true' : 'false');
  if (b.ttl_hours !== undefined) setSetting('cache.ttl_hours', String(Math.max(1, Math.min(720, Number(b.ttl_hours) || 24))));
  if (b.max_entries !== undefined) setSetting('cache.max_entries', String(Math.max(20, Math.min(5000, Number(b.max_entries) || 500))));
  if (b.dedupe_tool_reads !== undefined) setSetting('optimizer.dedupe_tool_reads', b.dedupe_tool_reads ? 'true' : 'false');
  if (b.auto_compact !== undefined) setSetting('optimizer.auto_compact', b.auto_compact ? 'true' : 'false');
  if (b.lazy_skill_loading !== undefined) setSetting('optimizer.lazy_skill_loading', b.lazy_skill_loading ? 'true' : 'false');
  if (b.prompt_cache_hints !== undefined) setSetting('optimizer.prompt_cache_hints', b.prompt_cache_hints ? 'true' : 'false');
  if (b.memory_token_budget !== undefined) setSetting('optimizer.memory_token_budget', String(Number(b.memory_token_budget) || 700));
  if (b.max_history_images !== undefined) setSetting('optimizer.max_history_images', String(Math.max(0, Number(b.max_history_images) || 4)));
  res.json({ ok: true, cache: cacheService.getCacheStats(), analytics: getTokenAnalytics({ days: 30 }) });
});

router.delete('/cache', (_req, res) => res.json(cacheService.clearCache()));
router.delete('/cache/:key', (req, res) => res.json(cacheService.deleteCacheEntry(req.params.key)));
router.delete('/logs', (_req, res) => { getDb().prepare('DELETE FROM token_usage').run(); res.json({ cleared: true }); });

module.exports = router;
