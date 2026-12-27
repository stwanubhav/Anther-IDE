'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getDb } = require('../db');
const { encryptSecret, decryptSecret, maskSecret } = require('../utils/security');
const { streamChatCompletion, isRetryableError } = require('./aiProviders');
const workspaceService = require('./workspaceService');
const { recordTokenUsage } = require('./tokenService');

const IGNORE = new Set(['node_modules', '.git', '.npm-cache', '__pycache__']);

function getSupervisorConfigRaw() {
  const row = getDb().prepare("SELECT * FROM supervisor_config WHERE id='default'").get();
  if (!row) {
    getDb().prepare("INSERT OR IGNORE INTO supervisor_config (id) VALUES ('default')").run();
    return getDb().prepare("SELECT * FROM supervisor_config WHERE id='default'").get();
  }
  return row;
}

function getSupervisorConfig({ includeKey = false } = {}) {
  const r = getSupervisorConfigRaw();
  const apiKey = decryptSecret(r.api_key_enc);
  let customHeaders = {};
  try { customHeaders = JSON.parse(r.custom_headers_json || '{}'); } catch (_) {}
  return {
    id: r.id,
    enabled: Boolean(r.enabled),
    provider_type: r.provider_type || 'openai',
    base_url: r.base_url || 'https://api.openai.com/v1',
    has_api_key: Boolean(apiKey),
    api_key_masked: maskSecret(apiKey),
    ...(includeKey ? { api_key: apiKey } : {}),
    model_id: r.model_id || '',
    custom_headers: customHeaders,
    task_goal: r.task_goal || '',
    expected_output_pattern: r.expected_output_pattern || '',
    require_output_file: Boolean(r.require_output_file),
    auto_answer_questions: Boolean(r.auto_answer_questions),
    max_rounds: Number(r.max_rounds) || 15,
    system_prompt: r.system_prompt || '',
    updated_at: r.updated_at,
  };
}

function saveSupervisorConfig(patch = {}) {
  const db = getDb();
  const cur = getSupervisorConfigRaw();
  const apiKeyEnc =
    patch.api_key !== undefined && patch.api_key !== '' && !String(patch.api_key).includes('••••')
      ? encryptSecret(String(patch.api_key).trim())
      : (patch.clear_api_key ? '' : cur.api_key_enc);

  const headersJson = typeof patch.custom_headers === 'string'
    ? patch.custom_headers
    : JSON.stringify(patch.custom_headers ?? JSON.parse(cur.custom_headers_json || '{}'));

  const providerType = ['openai', 'anthropic', 'gemini', 'ollama', 'custom'].includes(patch.provider_type)
    ? patch.provider_type
    : cur.provider_type;

  db.prepare(`
    UPDATE supervisor_config
    SET enabled=?, provider_type=?, base_url=?, api_key_enc=?, model_id=?, custom_headers_json=?,
        task_goal=?, expected_output_pattern=?, require_output_file=?, auto_answer_questions=?,
        max_rounds=?, system_prompt=?, updated_at=datetime('now')
    WHERE id='default'
  `).run(
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled,
    providerType,
    String(patch.base_url ?? cur.base_url).trim().replace(/\/+$/, ''),
    apiKeyEnc,
    String(patch.model_id ?? cur.model_id).trim(),
    headersJson,
    patch.task_goal !== undefined ? String(patch.task_goal) : cur.task_goal,
    patch.expected_output_pattern !== undefined ? String(patch.expected_output_pattern).trim() : cur.expected_output_pattern,
    patch.require_output_file !== undefined ? (patch.require_output_file ? 1 : 0) : cur.require_output_file,
    patch.auto_answer_questions !== undefined ? (patch.auto_answer_questions ? 1 : 0) : cur.auto_answer_questions,
    Math.min(50, Math.max(1, Number(patch.max_rounds ?? cur.max_rounds) || 15)),
    patch.system_prompt !== undefined ? String(patch.system_prompt) : cur.system_prompt
  );
  return getSupervisorConfig();
}

function buildProviderObj(cfg) {
  return {
    id: 'supervisor',
    name: 'Supervisor AI',
    type: cfg.provider_type || 'openai',
    base_url: String(cfg.base_url || '').replace(/\/+$/, ''),
    api_key: cfg.api_key || '',
    custom_headers: cfg.custom_headers || {},
    default_model: cfg.model_id || '',
    supports_vision: false,
    supports_reasoning: false,
    supports_tools: false,
  };
}

/**
 * Matches workspace files against one or more comma-separated glob patterns
 * (e.g. "*.pptx, output/*.pdf, report.md") to verify the deliverable actually exists on disk!
 */
function patternToRegex(pat) {
  const escaped = String(pat || '').trim().replace(/\\/g, '/').replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`(^|/)${escaped}$`, 'i');
}

function checkExpectedOutputFiles(patternStr = '', projectRootRel = '.') {
  const raw = String(patternStr || '').trim();
  if (!raw) return { checked: false, matched: [], found: true };
  const patterns = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!patterns.length) return { checked: false, matched: [], found: true };

  const regexes = patterns.map(patternToRegex);
  const root = workspaceService.getProjectRoot(projectRootRel);
  const matched = [];

  function scan(dir, rel = '') {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (IGNORE.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) scan(full, r);
      else if (regexes.some((rx) => rx.test(r) || rx.test(e.name))) {
        try {
          const st = fs.statSync(full);
          if (st.size > 0) {
            matched.push({ path: r, name: e.name, size: st.size, mtime: st.mtime.toISOString() });
          }
        } catch (_) {}
      }
    }
  }
  scan(root);
  matched.sort((a, b) => b.mtime.localeCompare(a.mtime));
  return { checked: true, patterns, matched, found: matched.length > 0 };
}

function logSupervisorEvent({ conversationId, round, decision, reason, workerOutputPreview = '', forwardedReply = '', filesFound = [], modelId = '', latencyMs = 0 }) {
  const id = crypto.randomUUID();
  getDb().prepare(`
    INSERT INTO supervisor_logs (id, conversation_id, round, decision, reason, worker_output_preview, forwarded_reply, files_found_json, model_id, latency_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, conversationId || '', round, decision, reason || '', String(workerOutputPreview || '').slice(0, 1000), forwardedReply || '', JSON.stringify(filesFound), modelId || '', Math.round(latencyMs));
  return { id, conversationId, round, decision, reason, workerOutputPreview: String(workerOutputPreview || '').slice(0, 1000), forwardedReply, filesFound, modelId, latencyMs, created_at: new Date().toISOString() };
}

function listSupervisorLogs({ conversationId = null, limit = 40 } = {}) {
  const rows = conversationId
    ? getDb().prepare('SELECT * FROM supervisor_logs WHERE conversation_id=? ORDER BY created_at DESC LIMIT ?').all(conversationId, limit)
    : getDb().prepare('SELECT * FROM supervisor_logs ORDER BY created_at DESC LIMIT ?').all(limit);
  return rows.map((r) => {
    let files = [];
    try { files = JSON.parse(r.files_found_json || '[]'); } catch (_) {}
    return { ...r, filesFound: files };
  });
}

function clearSupervisorLogs() {
  getDb().prepare('DELETE FROM supervisor_logs').run();
  return { cleared: true };
}

async function fetchSupervisorModels(override = null) {
  const cfg = { ...getSupervisorConfig({ includeKey: true }), ...(override || {}) };
  if (override?.api_key && String(override.api_key).includes('••••')) {
    cfg.api_key = getSupervisorConfig({ includeKey: true }).api_key;
  }
  const baseUrl = String(cfg.base_url || '').replace(/\/+$/, '');
  const headers = { 'Content-Type': 'application/json', ...(cfg.custom_headers || {}) };
  if (cfg.provider_type === 'anthropic') {
    if (cfg.api_key) headers['x-api-key'] = cfg.api_key;
    headers['anthropic-version'] = '2023-06-01';
    const res = await fetch(`${baseUrl}/v1/models`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Models fetch failed (${res.status})`);
    return ((await res.json()).data || []).map((m) => m.id);
  }
  if (cfg.provider_type === 'gemini') {
    const res = await fetch(`${baseUrl}/models${cfg.api_key ? `?key=${encodeURIComponent(cfg.api_key)}` : ''}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Gemini models failed (${res.status})`);
    return ((await res.json()).models || []).map((m) => String(m.name || '').replace(/^models\//, ''));
  }
  if (cfg.provider_type === 'ollama') {
    const res = await fetch(`${baseUrl}/api/tags`, { headers, signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(`Ollama failed (${res.status})`);
    return ((await res.json()).models || []).map((m) => m.name);
  }
  if (cfg.api_key) headers['Authorization'] = `Bearer ${cfg.api_key}`;
  const url = baseUrl.endsWith('/models') ? baseUrl : `${baseUrl}/models`;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Models fetch failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const list = Array.isArray(data) ? data : (data.data || data.models || []);
  return list.slice(0, 200).map((m) => m.id || m.name).filter(Boolean);
}

async function testSupervisorConnection(override = null) {
  const saved = getSupervisorConfig({ includeKey: true });
  const cfg = { ...saved, ...(override || {}) };
  if (!override?.api_key || String(override.api_key).includes('••••')) cfg.api_key = saved.api_key;
  if (!cfg.base_url || !cfg.model_id) throw new Error('Base URL and Model ID are required.');
  if (cfg.provider_type !== 'ollama' && !cfg.api_key) throw new Error('API key is required.');

  const res = await streamChatCompletion({
    provider: buildProviderObj(cfg),
    model: cfg.model_id,
    systemPrompt: 'Respond with valid JSON only: {"status":"OK","message":"Supervisor AI connected"}',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [], visionEnabled: false, reasoningEnabled: false, maxTokens: 60, temperature: 0,
    signal: AbortSignal.timeout(20000),
  });
  return { ok: true, reply: res.text.trim().slice(0, 200), latencyMs: res.latencyMs, usage: res.usage };
}

function parseSupervisorJson(raw) {
  const s = String(raw || '').trim();
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  try { return JSON.parse(candidate); } catch (_) {}
  const braceStart = candidate.indexOf('{');
  const braceEnd = candidate.lastIndexOf('}');
  if (braceStart !== -1 && braceEnd > braceStart) {
    try { return JSON.parse(candidate.slice(braceStart, braceEnd + 1)); } catch (_) {}
  }
  // Safe fallback if model replies in plain text
  const upper = s.toUpperCase();
  if (upper.includes('"DONE"') || /^DONE\b/i.test(s) || /TASK IS COMPLETE/i.test(s)) {
    return { status: 'DONE', reason: s.slice(0, 240), reply: '' };
  }
  return { status: 'CONTINUE', reason: 'Supervisor requested continuation', reply: s.slice(0, 1200) };
}

function collectRecentWorkerContext(conversationId, fallbackWorkerText = '') {
  const db = getDb();
  let latestWorkerText = String(fallbackWorkerText || '').trim();
  let recentToolSummary = [];
  let prevSupervisorNotes = [];

  if (conversationId) {
    try {
      const recentMsgs = db.prepare('SELECT id, role, content, model_id, metadata_json, created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 18').all(conversationId);
      if (!latestWorkerText) {
        const lastNonEmpty = recentMsgs.find((m) => m.role === 'assistant' && String(m.content || '').trim());
        if (lastNonEmpty) latestWorkerText = String(lastNonEmpty.content).trim();
      }
      const prevSup = recentMsgs
        .filter((m) => m.role === 'user' && String(m.content || '').startsWith('[Supervisor AI'))
        .slice(0, 3)
        .reverse();
      prevSupervisorNotes = prevSup.map((m) => String(m.content).replace(/\s+/g, ' ').slice(0, 240));

      const recentTools = db.prepare('SELECT tool_name, arguments_json, status, result_text FROM tool_calls WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 8').all(conversationId).reverse();
      recentToolSummary = recentTools.map((t) => {
        let argPreview = '';
        try {
          const parsed = JSON.parse(t.arguments_json || '{}');
          argPreview = parsed.path || parsed.command || parsed.query || parsed.title || JSON.stringify(parsed).slice(0, 60);
        } catch (_) {}
        return `- ${t.tool_name}(${String(argPreview).slice(0, 60)}) -> ${t.status}: ${String(t.result_text || '').replace(/\s+/g, ' ').slice(0, 90)}`;
      });
    } catch (_) {}
  }

  return {
    latestWorkerText: latestWorkerText || '(no text response emitted yet — check recent tool calls and workspace files)',
    recentToolSummary,
    prevSupervisorNotes,
  };
}

function sleepMs(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * Core 2-AI Supervisor Evaluation:
 * 1) Takes the Worker AI's FULL latest output + recent tool actions + prior rounds + live disk state.
 * 2) Decides DONE vs ANSWER_QUESTION vs CONTINUE.
 * 3) Sends a clear, second-person imperative instruction back to the Worker AI to achieve the goal!
 */
async function evaluateWorkerOutput({ conversationId, projectRootRel = '.', workerText = '', workerError = '', round = 1, signal = null }) {
  const cfg = getSupervisorConfig({ includeKey: true });
  if (!cfg.base_url || !cfg.model_id) throw new Error('Supervisor AI is not configured. Open /setup to configure API key & model.');
  if (cfg.provider_type !== 'ollama' && !cfg.api_key) throw new Error('Supervisor AI API key is missing. Open /setup.');

  const taskGoal = cfg.task_goal.trim() || 'Complete the user\'s requested task thoroughly and produce the expected output file(s).';
  const fileCheck = checkExpectedOutputFiles(cfg.expected_output_pattern, projectRootRel);
  const workerCtx = collectRecentWorkerContext(conversationId, workerText);

  // Build workspace snapshot (depth 3, including dot folders like .agents!)
  let wsSummary = '(empty)';
  try {
    const tree = workspaceService.listDirectoryTree('', { maxDepth: 3, projectRootRel });
    const lines = [];
    const walk = (nodes, d = 0) => { for (const n of nodes) { if (lines.length >= 65) return; lines.push(`${'  '.repeat(d)}${n.type === 'dir' ? n.name + '/' : `${n.name} (${n.size}B)`}`); if (n.children?.length) walk(n.children, d + 1); } };
    walk(tree);
    if (lines.length) wsSummary = lines.join('\n');
  } catch (_) {}

  const sysPrompt = [
    `You are the AUTONOMOUS SUPERVISOR AI overseeing a separate Worker coding AI inside Aether IDE.`,
    `Your ONLY job: FIRST carefully read the Worker AI's latest output and tool progress, THEN send back ONE clear, decisive reply TO the Worker AI so it finishes the Task Goal completely.`,
    cfg.system_prompt ? `\nExtra Supervisor Instructions:\n${cfg.system_prompt}` : '',
    `\nSTRICT ROLE & RESPONSE RULES:`,
    `1. Always address the Worker AI directly in second-person imperative (e.g., "Proceed with Option A and build questions.pptx next."). NEVER speak as the Worker ("I will...", "I'll start...").`,
    `2. NEVER repeat an instruction already completed or already sent in Previous Supervisor Rounds. Check WORKSPACE FILES and RECENT TOOL CALLS first!`,
    cfg.auto_answer_questions
      ? `3. If the Worker AI asked a question, presented options (A/B/C), or requested confirmation: choose "ANSWER_QUESTION", pick the BEST option that fulfills the Task Goal completely, and answer decisively in "reply".`
      : `3. Auto-answering Worker questions is DISABLED. If the Worker AI is genuinely blocked waiting for human-only info, choose "DONE" and clearly state the question in "reason".`,
    `4. If the Worker AI stopped early, hit an error, or required output file(s) are NOT yet created/verified on disk: choose "CONTINUE" and tell the Worker the EXACT next concrete action.`,
    `5. Choose "DONE" ONLY when the Task Goal is truly finished AND required output file(s) exist on disk (if specified).`,
    `6. Respond with STRICT JSON ONLY (no markdown, no extra prose):`,
    `{"worker_summary":"1-sentence summary of what Worker just said/did","status":"DONE"|"ANSWER_QUESTION"|"CONTINUE","reason":"brief factual reason","reply":"exact direct instruction to Worker AI (empty if DONE)"}`,
  ].filter(Boolean).join('\n');

  const userPayload = [
    `## TASK GOAL TO ACHIEVE\n${taskGoal}`,
    `## ROUND\n${round} of ${cfg.max_rounds}`,
    fileCheck.checked
      ? `## REQUIRED OUTPUT FILE CHECK (${cfg.expected_output_pattern})\n${fileCheck.found ? `FOUND (${fileCheck.matched.length}):\n` + fileCheck.matched.slice(0, 10).map((f) => `- ${f.path} (${f.size} bytes, ${f.mtime})`).join('\n') : 'NOT FOUND YET on disk! Task is NOT done.'}`
      : `## REQUIRED OUTPUT FILE CHECK\nNo specific filename pattern configured.`,
    `## LIVE WORKSPACE FILES\n${wsSummary}`,
    workerCtx.recentToolSummary.length ? `## RECENT WORKER TOOL CALLS (newest last)\n${workerCtx.recentToolSummary.join('\n')}` : '',
    workerCtx.prevSupervisorNotes.length ? `## PREVIOUS SUPERVISOR ROUNDS (DO NOT REPEAT)\n${workerCtx.prevSupervisorNotes.join('\n')}` : '',
    workerError ? `## WORKER ERROR / INTERRUPTION\n${workerError}` : '',
    `## WORKER AI'S LATEST OUTPUT / QUESTION (READ THIS FIRST)\n${workerCtx.latestWorkerText.slice(0, 5000)}`,
  ].filter(Boolean).join('\n\n');

  let res = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    if (signal?.aborted) throw new Error('Aborted');
    try {
      res = await streamChatCompletion({
        provider: buildProviderObj(cfg),
        model: cfg.model_id,
        systemPrompt: sysPrompt,
        messages: [{ role: 'user', content: userPayload }],
        tools: [], visionEnabled: false, reasoningEnabled: false, maxTokens: 1500, temperature: 0.1,
        signal: signal || AbortSignal.timeout(60000),
      });
      if (!String(res.text || '').trim() && attempt < 2) {
        await sleepMs(2000 * (attempt + 1), signal);
        continue;
      }
      break;
    } catch (err) {
      lastErr = err;
      if (err.name === 'AbortError' || signal?.aborted) throw err;
      if (attempt < 2 && isRetryableError(err)) {
        await sleepMs(2500 * (attempt + 1), signal);
        continue;
      }
      throw err;
    }
  }
  if (!res) throw lastErr || new Error('Supervisor AI returned no response.');

  recordTokenUsage({
    conversationId,
    providerId: 'supervisor',
    providerName: `Supervisor (${cfg.model_id})`,
    modelId: cfg.model_id,
    operation: 'supervisor_check',
    promptTokens: res.usage.prompt_tokens,
    completionTokens: res.usage.completion_tokens,
    reasoningTokens: res.usage.reasoning_tokens,
    cachedTokens: res.usage.cached_tokens,
    isEstimated: res.usage.is_estimated,
    latencyMs: res.latencyMs,
  });

  const parsed = parseSupervisorJson(res.text);
  let decision = String(parsed.status || 'CONTINUE').toUpperCase();
  if (!['DONE', 'ANSWER_QUESTION', 'CONTINUE'].includes(decision)) decision = 'CONTINUE';
  let reason = String(parsed.reason || '').trim();
  let reply = String(parsed.reply || '').trim();
  const workerSummary = String(parsed.worker_summary || '').trim();

  // Role-confusion guard: if Supervisor accidentally spoke as the Worker ("I'll start..."), convert to direct instruction!
  if (/^\s*(i'll|i will|let me)\s+(start|begin|inspect|extract|check|load)/i.test(reply)) {
    reply = `Do NOT stop at planning. ${fileCheck.checked && !fileCheck.found ? `Create and verify "${cfg.expected_output_pattern}" directly now, using the files already in the workspace (do not re-extract already existing folders).` : 'Continue directly from your current workspace state and finish the remaining task goal steps now.'}`;
  }

  // Hard safety guard: NEVER accept DONE if a required output file pattern was configured and NOT found on disk!
  if (decision === 'DONE' && cfg.require_output_file && fileCheck.checked && !fileCheck.found) {
    decision = 'CONTINUE';
    reason = `Output file matching "${cfg.expected_output_pattern}" is NOT on disk yet! (Overrode premature DONE.)`;
    reply = `The required output file matching "${cfg.expected_output_pattern}" has NOT been created in the workspace yet. Do not stop until you generate it, save it in the workspace, verify it exists and is non-empty, and report its exact path.`;
  }

  if (decision !== 'DONE' && !reply) {
    reply = workerError
      ? `Recover from the previous issue (${workerError.slice(0, 120)}) and continue directly from the files already in the workspace until finished: ${taskGoal.slice(0, 400)}`
      : `Continue directly from your latest progress and workspace files until the goal is finished and verified${cfg.expected_output_pattern ? ` (output required: ${cfg.expected_output_pattern})` : ''}.`;
  }

  const workerOutputPreview = (workerSummary ? `[Summary] ${workerSummary}\n` : '') + workerCtx.latestWorkerText.slice(0, 600);
  const logEntry = logSupervisorEvent({
    conversationId, round, decision, reason,
    workerOutputPreview,
    forwardedReply: decision === 'DONE' ? '' : reply,
    filesFound: fileCheck.matched, modelId: cfg.model_id, latencyMs: res.latencyMs,
  });

  return { decision, reason, reply, workerOutputPreview, workerSummary, fileCheck, logEntry, latencyMs: res.latencyMs };
}

module.exports = {
  getSupervisorConfig,
  saveSupervisorConfig,
  checkExpectedOutputFiles,
  listSupervisorLogs,
  clearSupervisorLogs,
  fetchSupervisorModels,
  testSupervisorConnection,
  evaluateWorkerOutput,
  logSupervisorEvent,
};
