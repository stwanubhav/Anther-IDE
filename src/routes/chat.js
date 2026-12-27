'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { PATHS, MAX_UPLOAD_SIZE } = require('../config');
const { getDb } = require('../db');
const {
  startBackgroundAgentTurn,
  subscribeToConversation,
  getActiveTaskState,
  listRunningConversations,
  stopConversationRun,
  compactConversation,
} = require('../services/agentLoop');
const { getProviderInternal } = require('../services/aiProviders');

const router = express.Router();
const uploadDir = path.join(PATHS.uploads, 'attachments');
fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({ dest: uploadDir, limits: { fileSize: MAX_UPLOAD_SIZE } });

router.get('/running', (_req, res) => res.json({ running: listRunningConversations() }));

router.get('/conversations', (req, res) => {
  const db = getDb();
  const projectId = req.query.projectId || null;
  const rows = projectId
    ? db.prepare('SELECT * FROM conversations WHERE project_id=? OR project_id IS NULL ORDER BY updated_at DESC').all(projectId)
    : db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC').all();
  res.json({ conversations: rows.map((c) => ({ ...c, is_running: getActiveTaskState(c.id).running })) });
});

router.post('/conversations', (req, res) => {
  const db = getDb();
  const b = req.body || {};
  const dp = getProviderInternal(b.provider_id);
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO conversations (id, project_id, title, provider_id, model_id, mode, vision_enabled, reasoning_enabled, reasoning_effort) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, b.project_id || 'default-workspace', b.title || 'New Conversation', b.provider_id || dp?.id || null, b.model_id || dp?.default_model || null, b.mode || 'agent', b.vision_enabled === false ? 0 : 1, b.reasoning_enabled === false ? 0 : 1, b.reasoning_effort || 'medium');
  res.json({ conversation: db.prepare('SELECT * FROM conversations WHERE id=?').get(id) });
});

router.get('/conversations/:id', (req, res) => {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found' });
  const attStmt = db.prepare('SELECT id, kind, filename, mime_type, size_bytes, workspace_rel_path FROM message_attachments WHERE message_id=?');
  const tcStmt = db.prepare('SELECT * FROM tool_calls WHERE message_id=? ORDER BY created_at ASC');
  const messages = db.prepare('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at ASC, rowid ASC').all(conv.id).map((m) => ({
    ...m,
    attachments: attStmt.all(m.id).map((a) => ({ ...a, url: `/api/chat/attachments/${a.id}` })),
    tool_calls: tcStmt.all(m.id).map((tc) => { let args = {}; try { args = JSON.parse(tc.arguments_json || '{}'); } catch (_) {} return { ...tc, arguments: args }; }),
  }));
  const plan = db.prepare('SELECT * FROM task_plans WHERE conversation_id=?').get(conv.id);
  let parsedPlan = null;
  if (plan) { let steps = []; try { steps = JSON.parse(plan.steps_json || '[]'); } catch (_) {} parsedPlan = { title: plan.title, steps, updated_at: plan.updated_at }; }
  const artifacts = db.prepare('SELECT * FROM artifacts WHERE conversation_id=? ORDER BY updated_at DESC').all(conv.id);
  res.json({ conversation: conv, messages, plan: parsedPlan, artifacts, activeTask: getActiveTaskState(conv.id) });
});

router.patch('/conversations/:id', (req, res) => {
  const db = getDb();
  const c = db.prepare('SELECT * FROM conversations WHERE id=?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Not found' });
  const b = req.body || {};
  db.prepare(`UPDATE conversations SET title=?, provider_id=?, model_id=?, mode=?, vision_enabled=?, reasoning_enabled=?, reasoning_effort=?, system_prompt_override=?, updated_at=datetime('now') WHERE id=?`)
    .run(b.title ?? c.title, b.provider_id ?? c.provider_id, b.model_id ?? c.model_id, b.mode ?? c.mode, b.vision_enabled !== undefined ? (b.vision_enabled ? 1 : 0) : c.vision_enabled, b.reasoning_enabled !== undefined ? (b.reasoning_enabled ? 1 : 0) : c.reasoning_enabled, b.reasoning_effort ?? c.reasoning_effort, b.system_prompt_override ?? c.system_prompt_override, c.id);
  res.json({ conversation: db.prepare('SELECT * FROM conversations WHERE id=?').get(c.id) });
});

router.delete('/conversations/:id', (req, res) => {
  stopConversationRun(req.params.id);
  getDb().prepare('DELETE FROM conversations WHERE id=?').run(req.params.id);
  res.json({ deleted: true });
});

// Start detached 24x7 background task (NEVER killed on browser close/refresh!)
router.post('/conversations/:id/send', (req, res) => {
  try {
    const b = req.body || {};
    const safeAtts = (Array.isArray(b.attachments) ? b.attachments : []).filter((a) => a && a.storage_path && path.resolve(a.storage_path).startsWith(uploadDir));
    const result = startBackgroundAgentTurn({
      conversationId: req.params.id,
      userMessage: String(b.message || ''),
      attachments: safeAtts,
      providerId: b.provider_id || null,
      modelId: b.model_id || null,
      mode: b.mode || null,
      visionEnabled: b.vision_enabled !== undefined ? Boolean(b.vision_enabled) : null,
      reasoningEnabled: b.reasoning_enabled !== undefined ? Boolean(b.reasoning_enabled) : null,
      reasoningEffort: b.reasoning_effort || null,
      forcedSkills: Array.isArray(b.forced_skills) ? b.forced_skills : [],
      activeFile: b.active_file || null,
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Re-attachable SSE stream for any running conversation!
router.get('/conversations/:id/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const write = (event, data) => {
    if (closed || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  if (!getActiveTaskState(req.params.id).running) {
    write('idle', { running: false });
    res.end();
    return;
  }

  const unsub = subscribeToConversation(req.params.id, (ev, data) => {
    write(ev, data);
    if (ev === 'done' || ev === 'error') {
      unsub();
      if (!res.writableEnded) res.end();
    }
  });

  const keepAlive = setInterval(() => { if (!closed && !res.writableEnded) res.write(': ping\n\n'); }, 15000);
  // Closing browser / refreshing ONLY unsubscribes — NEVER aborts the running task!
  req.on('close', () => {
    closed = true;
    clearInterval(keepAlive);
    unsub();
  });
});

router.post('/conversations/:id/stop', (req, res) => res.json({ stopped: stopConversationRun(req.params.id) }));
router.post('/conversations/:id/compact', async (req, res) => {
  try { res.json(await compactConversation(req.params.id, { force: true, providerId: req.body?.provider_id || null, modelId: req.body?.model_id || null })); }
  catch (err) { res.status(400).json({ error: err.message }); }
});

router.post('/attachments/upload', upload.array('files', 15), (req, res) => {
  const uploaded = (req.files || []).map((f) => {
    const ext = path.extname(f.originalname || '').toLowerCase();
    const isImg = /^image\//i.test(f.mimetype) || ['.png','.jpg','.jpeg','.webp','.gif'].includes(ext);
    const dest = path.join(uploadDir, `${crypto.randomUUID()}${ext || (isImg ? '.png' : '.bin')}`);
    fs.renameSync(f.path, dest);
    return { kind: isImg ? 'image' : 'file', filename: f.originalname, mime_type: f.mimetype || (isImg ? 'image/png' : 'application/octet-stream'), size_bytes: f.size, storage_path: dest };
  });
  res.json({ attachments: uploaded });
});

router.get('/attachments/:id', (req, res) => {
  const r = getDb().prepare('SELECT * FROM message_attachments WHERE id=?').get(req.params.id);
  if (!r || !r.storage_path || !fs.existsSync(r.storage_path)) return res.status(404).send('Not found');
  res.type(r.mime_type || 'application/octet-stream').sendFile(r.storage_path);
});

module.exports = router;
