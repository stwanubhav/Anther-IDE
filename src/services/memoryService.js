'use strict';

const crypto = require('crypto');
const { getDb, getSetting } = require('../db');
const { estimateTextTokens } = require('../utils/tokens');

function extractKeywords(text) {
  const stop = new Set(['the','and','for','with','that','this','from','have','will','your','what','when','where','which','about','into','just','like','make','use','using','used','can','are','was','were','been','has','had','not','but','all','also','our','out','you','they','them','then','than','would','could','should','want','need','please','help','file','code','does','done','some','more','very','how','why','its','any']);
  const words = String(text || '').toLowerCase().replace(/[^a-z0-9_./-]+/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !stop.has(w));
  const freq = new Map();
  for (const w of words) freq.set(w, (freq.get(w) || 0) + 1);
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([w]) => w);
}

function listMemories({ scope = null, projectId = null, category = null, search = '', enabledOnly = false } = {}) {
  const clauses = [];
  const params = [];
  if (scope) { clauses.push('scope = ?'); params.push(scope); }
  if (projectId) { clauses.push("(scope = 'global' OR project_id = ?)"); params.push(projectId); }
  if (category) { clauses.push('category = ?'); params.push(category); }
  if (enabledOnly) clauses.push('enabled = 1');
  if (search && search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    clauses.push('(LOWER(title) LIKE ? OR LOWER(content) LIKE ? OR LOWER(keywords) LIKE ?)');
    params.push(q, q, q);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return getDb().prepare(`SELECT * FROM memories ${where} ORDER BY pinned DESC, importance DESC, updated_at DESC`).all(...params);
}

function createMemory({ scope = 'global', projectId = null, category = 'fact', title, content, keywords = '', pinned = false, enabled = true, importance = 3, sourceConversationId = '', sourceModel = '' }) {
  const db = getDb();
  const cleanTitle = String(title || '').trim() || String(content || '').slice(0, 60);
  const cleanContent = String(content || '').trim();
  if (!cleanContent) throw new Error('Memory content is required');
  const existing = db.prepare("SELECT id FROM memories WHERE LOWER(title) = LOWER(?) AND scope = ? AND COALESCE(project_id,'') = COALESCE(?,'')").get(cleanTitle, scope, scope === 'project' ? projectId : null);
  const kw = String(keywords || '').trim() || extractKeywords(`${cleanTitle} ${cleanContent}`).join(' ');
  const tokEst = estimateTextTokens(`${cleanTitle}: ${cleanContent}`);

  if (existing) {
    db.prepare(`UPDATE memories SET content=?, category=?, keywords=?, importance=?, source_model=?, token_estimate=?, updated_at=datetime('now') WHERE id=?`)
      .run(cleanContent, category, kw, Math.min(5, Math.max(1, Number(importance) || 3)), sourceModel, tokEst, existing.id);
    return db.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id);
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO memories (id, scope, project_id, category, title, content, keywords, pinned, enabled, importance, source_conversation_id, source_model, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, scope === 'project' ? 'project' : 'global', scope === 'project' ? projectId : null, category, cleanTitle, cleanContent, kw, pinned ? 1 : 0, enabled ? 1 : 0, Math.min(5, Math.max(1, Number(importance) || 3)), sourceConversationId || '', sourceModel || '', tokEst);
  return db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

function updateMemory(id, patch) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!cur) throw new Error('Memory not found');
  const next = {
    scope: patch.scope ?? cur.scope,
    project_id: patch.scope === 'global' ? null : (patch.projectId ?? patch.project_id ?? cur.project_id),
    category: patch.category ?? cur.category,
    title: patch.title !== undefined ? String(patch.title).trim() : cur.title,
    content: patch.content !== undefined ? String(patch.content).trim() : cur.content,
    keywords: patch.keywords !== undefined ? String(patch.keywords).trim() : cur.keywords,
    pinned: patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : cur.pinned,
    enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
    importance: patch.importance !== undefined ? Math.min(5, Math.max(1, Number(patch.importance) || 3)) : cur.importance,
  };
  if (!next.keywords) next.keywords = extractKeywords(`${next.title} ${next.content}`).join(' ');
  const tokEst = estimateTextTokens(`${next.title}: ${next.content}`);
  db.prepare(`UPDATE memories SET scope=?, project_id=?, category=?, title=?, content=?, keywords=?, pinned=?, enabled=?, importance=?, token_estimate=?, updated_at=datetime('now') WHERE id=?`)
    .run(next.scope, next.project_id, next.category, next.title, next.content, next.keywords, next.pinned, next.enabled, next.importance, tokEst, id);
  return db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
}

function deleteMemory(id) {
  getDb().prepare('DELETE FROM memories WHERE id = ?').run(id);
  return { deleted: true, id };
}

function buildMemoryContextBlock({ query = '', projectId = null, maxTokens = null } = {}) {
  const budget = maxTokens || Number(getSetting('optimizer.memory_token_budget', '700')) || 700;
  const all = listMemories({ projectId, enabledOnly: true });
  if (!all.length) return { text: '', selected: [], tokensUsed: 0, tokensSaved: 0 };

  const qTerms = new Set(extractKeywords(query));
  const qLower = String(query || '').toLowerCase();
  const scored = all.map((m) => {
    let score = (m.pinned ? 1000 : 0) + m.importance * 5 + (m.scope === 'project' && m.project_id === projectId ? 8 : 0);
    const kwList = String(m.keywords || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
    const hay = `${m.title} ${m.content}`.toLowerCase();
    for (const t of qTerms) score += kwList.includes(t) ? 12 : (hay.includes(t) ? 5 : 0);
    if (qLower && m.title && qLower.includes(m.title.toLowerCase())) score += 20;
    return { memory: m, score };
  }).sort((a, b) => b.score - a.score);

  const selected = [];
  let tokensUsed = 0;
  let totalAvail = 0;
  for (const { memory, score } of scored) {
    const est = memory.token_estimate || estimateTextTokens(`${memory.title}: ${memory.content}`);
    totalAvail += est;
    if ((memory.pinned || score >= 18 || selected.length < 3) && tokensUsed + est <= budget) {
      selected.push(memory);
      tokensUsed += est;
    }
  }
  if (!selected.length) return { text: '', selected: [], tokensUsed: 0, tokensSaved: totalAvail };
  const bump = getDb().prepare("UPDATE memories SET hit_count = hit_count + 1, last_used_at = datetime('now') WHERE id = ?");
  for (const m of selected) bump.run(m.id);

  const lines = ['## Persistent Cross-Model Memory', 'Shared across ALL AI providers and models:'];
  for (const m of selected) lines.push(`- [${m.scope}:${m.category}${m.pinned ? ':pinned' : ''}] **${m.title}**: ${m.content}`);
  return { text: lines.join('\n'), selected, tokensUsed, tokensSaved: Math.max(0, totalAvail - tokensUsed) };
}

function captureHeuristicMemories(userText, conversationId = '', modelId = '', projectId = null) {
  if (!userText || userText.length < 12) return [];
  const patterns = [
    /(?:please\s+)?remember\s+(?:that\s+)?([^.!?\n]{10,240})/gi,
    /(?:always\s+use|always\s+prefer|from\s+now\s+on\s*,?\s*)([^.!?\n]{8,220})/gi,
    /(?:never\s+use|do\s+not\s+use|don't\s+use)\s+([^.!?\n]{8,200})/gi,
  ];
  const saved = [];
  for (const rx of patterns) {
    let match;
    while ((match = rx.exec(userText)) !== null) {
      const phrase = match[0].trim();
      try {
        saved.push(createMemory({
          scope: projectId ? 'project' : 'global',
          projectId,
          category: /never|don't/i.test(phrase) ? 'rule' : 'preference',
          title: phrase.slice(0, 56).trim(),
          content: phrase,
          importance: 4,
          sourceConversationId: conversationId,
          sourceModel: modelId || 'auto',
        }));
      } catch (_) {}
    }
  }
  return saved;
}

module.exports = { listMemories, createMemory, updateMemory, deleteMemory, buildMemoryContextBlock, captureHeuristicMemories };
