'use strict';

const express = require('express');
const crypto = require('crypto');
const sup = require('../services/supervisorService');
const { startBackgroundAgentTurn } = require('../services/agentLoop');
const { getDb } = require('../db');
const { getProviderInternal } = require('../services/aiProviders');

const router = express.Router();

router.get('/config', (_req, res) => {
  const config = sup.getSupervisorConfig();
  const fileCheck = sup.checkExpectedOutputFiles(config.expected_output_pattern, '.');
  res.json({ config, fileCheck });
});

router.put('/config', (req, res) => {
  try {
    const config = sup.saveSupervisorConfig(req.body || {});
    const fileCheck = sup.checkExpectedOutputFiles(config.expected_output_pattern, '.');
    res.json({ config, fileCheck });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/toggle', (req, res) => {
  const cur = sup.getSupervisorConfig();
  const enabled = req.body?.enabled !== undefined ? Boolean(req.body.enabled) : !cur.enabled;
  const config = sup.saveSupervisorConfig({ enabled });
  res.json({ config });
});

router.post('/fetch-models', async (req, res) => {
  try {
    const models = await sup.fetchSupervisorModels(req.body || null);
    res.json({ models });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/test', async (req, res) => {
  try {
    const result = await sup.testSupervisorConnection(req.body || null);
    res.json(result);
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

router.get('/check-files', (req, res) => {
  const cfg = sup.getSupervisorConfig();
  const pattern = req.query.pattern !== undefined ? String(req.query.pattern) : cfg.expected_output_pattern;
  res.json(sup.checkExpectedOutputFiles(pattern, '.'));
});

// Zero-extension Auto-Analysis preview for any task description
router.post('/analyze', (req, res) => {
  const text = String(req.body?.task_goal || '');
  const analysis = sup.analyzeTaskIntent(text);
  const fileCheck = analysis.autoPattern ? sup.checkExpectedOutputFiles(analysis.autoPattern, '.') : { checked: false, matched: [], found: true };
  res.json({ analysis, fileCheck });
});

router.get('/logs', (req, res) => {
  res.json({ logs: sup.listSupervisorLogs({ conversationId: req.query.conversationId || null, limit: Number(req.query.limit) || 40 }) });
});

router.delete('/logs', (_req, res) => res.json(sup.clearSupervisorLogs()));

// One-click: enable Auto-Pilot Supervisor & immediately start tracking the task in a chat!
router.post('/start-task', (req, res) => {
  try {
    const b = req.body || {};
    const cfg = sup.saveSupervisorConfig({ ...b, enabled: true });
    if (!cfg.task_goal.trim()) return res.status(400).json({ error: 'Enter the Task Goal to track first.' });
    if (!cfg.model_id) return res.status(400).json({ error: 'Configure the Supervisor AI Model first.' });

    const db = getDb();
    let convId = b.conversation_id;
    const projectId = b.project_id || 'default-workspace';
    if (!convId || !db.prepare('SELECT id FROM conversations WHERE id=?').get(convId)) {
      const dp = getProviderInternal(b.worker_provider_id);
      convId = crypto.randomUUID();
      db.prepare(`INSERT INTO conversations (id, project_id, title, provider_id, model_id, mode, vision_enabled, reasoning_enabled) VALUES (?, ?, ?, ?, ?, 'agent', 1, 1)`)
        .run(convId, projectId, `Auto-Pilot: ${cfg.task_goal.slice(0, 44)}`, b.worker_provider_id || dp?.id || null, b.worker_model_id || dp?.default_model || null);
    }

    const prompt = [
      cfg.task_goal.trim(),
      cfg.expected_output_pattern ? `\nRequired output file(s) to create and verify in the workspace: ${cfg.expected_output_pattern}` : '',
      `\n(Autonomous 24×7 Auto-Pilot is active. Work thoroughly until the task is complete and output file(s) are saved and verified.)`,
    ].join('\n');

    const run = startBackgroundAgentTurn({
      conversationId: convId,
      userMessage: prompt,
      providerId: b.worker_provider_id || null,
      modelId: b.worker_model_id || null,
      mode: 'agent',
      visionEnabled: true,
    });
    res.json({ ok: true, config: cfg, conversationId: convId, ...run });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Resume Auto-Pilot on an EXISTING conversation (keeps all prior progress & files intact!)
router.post('/resume', (req, res) => {
  try {
    const b = req.body || {};
    const convId = b.conversation_id;
    const db = getDb();
    if (!convId) return res.status(400).json({ error: 'conversation_id is required.' });
    const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(convId);
    if (!conv) return res.status(404).json({ error: 'Conversation not found.' });

    const cfg = sup.saveSupervisorConfig({ enabled: true });
    if (!cfg.model_id) return res.status(400).json({ error: 'Configure the Supervisor AI Model first in /setup.' });

    const resumePrompt = b.message || [
      `Resume the Auto-Pilot task directly from the current workspace state and prior messages. Do NOT repeat already completed steps (e.g., already unpacked skills or extracted images).`,
      cfg.expected_output_pattern ? `Required output file(s) to finish and verify on disk: ${cfg.expected_output_pattern}` : '',
    ].filter(Boolean).join('\n');

    const run = startBackgroundAgentTurn({
      conversationId: convId,
      userMessage: resumePrompt,
      providerId: b.worker_provider_id || conv.provider_id || null,
      modelId: b.worker_model_id || conv.model_id || null,
      mode: 'agent',
      visionEnabled: true,
    });
    res.json({ ok: true, config: cfg, conversationId: convId, ...run });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

module.exports = router;
