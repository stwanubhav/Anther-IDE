'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { getDb, getSetting } = require('../db');
const { streamChatCompletion, getProviderInternal, getModelMeta, isRetryableError } = require('./aiProviders');
const { getToolDefinitions, executeToolCall, parseFallbackXmlToolCalls, PARALLEL_SAFE_TOOLS } = require('./toolEngine');
const { buildMemoryContextBlock, captureHeuristicMemories } = require('./memoryService');
const { buildSkillContextBlock, syncSkillsFromDisk } = require('./skillService');
const { recordTokenUsage } = require('./tokenService');
const { listDirectoryTree } = require('./workspaceService');
const { estimateMessagesTokens, estimateTextTokens } = require('../utils/tokens');
const supervisorService = require('./supervisorService');
const cacheService = require('./cacheService');

/**
 * 24x7 DETACHED BACKGROUND TASK MANAGER:
 * Tasks run on the Node.js server completely independent of any browser tab/SSE connection!
 * Refreshing (F5), closing the browser, or losing internet NEVER stops a running task.
 * Clients can subscribe/re-attach anytime via subscribeToConversation().
 */
const activeTasks = new Map(); // conversationId -> { taskId, controller, subscribers: Set<fn>, live: {...}, startedAt }

function getActiveTaskState(conversationId) {
  const t = activeTasks.get(conversationId);
  if (!t) return { running: false };
  return { running: true, taskId: t.taskId, startedAt: t.startedAt, live: t.live };
}

function listRunningConversations() {
  return [...activeTasks.entries()].map(([conversationId, t]) => ({
    conversationId, taskId: t.taskId, startedAt: t.startedAt, step: t.live.step, model: t.live.model, statusText: t.live.statusText,
  }));
}

function subscribeToConversation(conversationId, onEvent) {
  const task = activeTasks.get(conversationId);
  if (!task) return () => {};
  task.subscribers.add(onEvent);
  // Immediately send live snapshot so a refreshed browser catches right up!
  onEvent('snapshot', { taskId: task.taskId, startedAt: task.startedAt, ...task.live });
  return () => { task.subscribers.delete(onEvent); };
}

function stopConversationRun(conversationId) {
  const t = activeTasks.get(conversationId);
  if (!t) return false;
  t.controller.abort();
  return true;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function buildSystemPrompt({ conv, mode, projectRootRel, memoryBlock, skillBlock, activeFile, forceXmlTools = false }) {
  const parts = [
    `You are Aether, a 24x7 autonomous AI coding agent inside Aether IDE (Antigravity + Gemini Helium style).`,
    `Work thoroughly until the user's task is genuinely finished. Be concise, accurate, and format output in Markdown.`,
  ];
  if (mode === 'agent') parts.push(`## Mode: AGENT\nYou can directly inspect, create, edit, and delete workspace files, run shell commands, save/recall cross-model memory, load skills, update your task plan, update your live focus label, and create artifacts. \`read_file\` supports BOTH text files and image files (.png, .jpg, .jpeg, .webp, .gif, .bmp) visually when Image/Vision is enabled.\n\n## Antigravity Execution Discipline (Follow for Every Model)\n- **Inspect first, batch reads:** Read relevant files in parallel before editing. Never guess file contents.\n- **Live updates:** For multi-step tasks (3+ steps), call \`update_task_plan\` early with 3–8 short imperative steps (only active step \`in_progress\`), and call \`update_focus\` (3–8 words) when switching phases. Keep chat prose short and milestone-based.\n- **Self-repair:** If a tool returns an error (including JSON/parameter errors), read it carefully, fix the call, and retry.\n- **Verify before finishing:** Check syntax, run tests, or confirm output files exist on disk before declaring completion. Mark all checklist steps \`done\` and end with a concise summary of what changed and what was verified.`);
  else if (mode === 'plan') parts.push(`## Mode: PLAN\nRead-only planning mode. Inspect files and produce an actionable step-by-step plan via \`update_task_plan\` or \`create_artifact\`. Do not edit files.`);
  else parts.push(`## Mode: ASK\nAnswer concisely. You may read/search files, recall memory, or load skills, but do not edit files.`);

  if (forceXmlTools && mode !== 'ask') {
    parts.push(`## Tool Call Fallback Format (XML)\nThis model/provider does not accept native JSON tool schemas. When you need to call a tool, output one or more blocks strictly like:\n\`<tool_call>{"name":"read_file","arguments":{"path":"file.js"}}</tool_call>\``);
  }

  parts.push(`## Memory & Token Efficiency\n- Call \`memory_save\` for important user preferences, architecture decisions, or solved bugs so future models remember them.\n- Read only needed line ranges to avoid bloating context and prevent upstream timeouts.`);
  if (conv.system_prompt_override) parts.push(`## Custom Workspace Instructions\n${conv.system_prompt_override}`);
  const globalPrompt = getSetting('agent.default_system_prompt', '');
  if (globalPrompt) parts.push(`## Global Instructions\n${globalPrompt}`);
  if (skillBlock) parts.push(skillBlock);
  if (memoryBlock) parts.push(memoryBlock);
  if (conv.rolling_summary) parts.push(`## Earlier Conversation Summary (Compacted)\n${conv.rolling_summary}`);

  try {
    const tree = listDirectoryTree('', { maxDepth: 2, projectRootRel });
    const lines = [];
    const walk = (nodes, d = 0) => { for (const n of nodes) { if (lines.length >= 60) return; lines.push(`${'  '.repeat(d)}${n.type === 'dir' ? n.name + '/' : n.name}`); if (n.children?.length) walk(n.children, d + 1); } };
    walk(tree);
    if (lines.length) parts.push(`## Workspace Snapshot\n\`\`\`\n${lines.join('\n')}\n\`\`\``);
  } catch (_) {}

  if (activeFile?.path) parts.push(`## Active Editor File\n\`${activeFile.path}\``);
  return parts.join('\n\n');
}

function loadAttachmentAsDataUrl(att) {
  try {
    if (!att.storage_path || !fs.existsSync(att.storage_path)) return null;
    return `data:${att.mime_type || 'image/png'};base64,${fs.readFileSync(att.storage_path).toString('base64')}`;
  } catch (_) { return null; }
}

/**
 * Builds conversation messages with a smart cap on old base64 images
 * so long sessions NEVER blow up to 10+ MB like Kilo Code did!
 */
function buildConversationMessages(conversationId, visionEnabled) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM messages WHERE conversation_id=? AND is_compacted=0 ORDER BY created_at ASC, rowid ASC').all(conversationId);
  const attachStmt = db.prepare('SELECT * FROM message_attachments WHERE message_id=?');
  const tcStmt = db.prepare('SELECT * FROM tool_calls WHERE message_id=? ORDER BY created_at ASC');
  const maxImages = Math.max(0, Number(getSetting('optimizer.max_history_images', '4')) || 4);

  // Identify the newest user message IDs that have images so we only inline the latest maxImages
  const allMsgAttachments = rows.map((r) => ({ id: r.id, role: r.role, atts: r.role === 'user' ? attachStmt.all(r.id) : [] }));
  const keepImgIds = new Set();
  if (visionEnabled && maxImages > 0) {
    let remaining = maxImages;
    for (let i = allMsgAttachments.length - 1; i >= 0 && remaining > 0; i--) {
      for (const a of allMsgAttachments[i].atts) {
        if (a.kind === 'image' && remaining > 0) { keepImgIds.add(a.id); remaining--; }
      }
    }
  }

  const messages = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const atts = allMsgAttachments[i].atts;
    if (r.role === 'user') {
      if (atts.length && visionEnabled) {
        const parts = [{ type: 'text', text: r.content || '' }];
        let omittedOld = 0;
        for (const a of atts) {
          if (a.kind === 'image') {
            if (keepImgIds.has(a.id)) {
              const url = loadAttachmentAsDataUrl(a);
              if (url) parts.push({ type: 'image_url', image_url: { url, detail: 'auto' } });
            } else omittedOld++;
          } else {
            parts.push({ type: 'text', text: `\n[Attached file: ${a.filename}${a.workspace_rel_path ? ` (${a.workspace_rel_path})` : ''}]` });
          }
        }
        if (omittedOld > 0) parts.push({ type: 'text', text: `\n[${omittedOld} older image(s) omitted to optimize payload & tokens]` });
        messages.push({ role: 'user', content: parts });
      } else {
        let text = r.content || '';
        const imgs = atts.filter((a) => a.kind === 'image').length;
        if (imgs > 0) text += `\n[${imgs} image attachment(s) — Image/Vision toggle is OFF]`;
        for (const f of atts.filter((a) => a.kind !== 'image')) text += `\n[Attached file: ${f.filename}]`;
        messages.push({ role: 'user', content: text });
      }
    } else if (r.role === 'assistant') {
      const tcs = tcStmt.all(r.id);
      if (tcs.length) {
        messages.push({ role: 'assistant', content: r.content || '', tool_calls: tcs.map((t) => { let a = {}; try { a = JSON.parse(t.arguments_json || '{}'); } catch (_) {} return { id: t.tool_call_id || t.id, name: t.tool_name, arguments: a }; }) });
        for (const t of tcs) messages.push({ role: 'tool', tool_call_id: t.tool_call_id || t.id, name: t.tool_name, content: t.result_text || '' });
      } else messages.push({ role: 'assistant', content: r.content || '' });
    }
  }
  return messages;
}

async function compactConversation(conversationId, { keepRecent = null, providerId = null, modelId = null, force = false } = {}) {
  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
  if (!conv) throw new Error('Conversation not found');
  const keep = keepRecent ?? (Number(getSetting('optimizer.recent_messages_keep', '10')) || 10);
  const activeRows = db.prepare('SELECT * FROM messages WHERE conversation_id=? AND is_compacted=0 ORDER BY created_at ASC, rowid ASC').all(conversationId);
  if (!force && activeRows.length <= keep + 2) return { compacted: false, reason: 'Already compact', savedTokens: 0 };
  const cutoff = force ? Math.max(1, activeRows.length - Math.max(2, Math.min(keep, 6))) : activeRows.length - keep;
  const toCompact = activeRows.slice(0, cutoff);
  if (!toCompact.length) return { compacted: false, reason: 'Nothing to compact', savedTokens: 0 };

  const transcript = toCompact.map((m) => `${m.role.toUpperCase()}: ${String(m.content || '').slice(0, 1200)}`).join('\n\n');
  const beforeTokens = estimateTextTokens(transcript) + estimateTextTokens(conv.rolling_summary || '');
  let summary = '';
  const provider = getProviderInternal(providerId || conv.provider_id);
  const model = modelId || conv.model_id || provider?.default_model;
  if (provider && model && (provider.type === 'ollama' || provider.api_key)) {
    try {
      const res = await streamChatCompletion({
        provider, model,
        systemPrompt: 'Summarize this conversation concisely (<250 words) keeping goals, files edited, key decisions, and open tasks. Bullets only.',
        messages: [{ role: 'user', content: `${conv.rolling_summary ? `PREVIOUS:\n${conv.rolling_summary}\n\n` : ''}NEW:\n${transcript}` }],
        tools: [], visionEnabled: false, reasoningEnabled: false, maxTokens: 450, temperature: 0.1, signal: AbortSignal.timeout(25000),
      });
      summary = res.text.trim();
      recordTokenUsage({ conversationId, providerId: provider.id, providerName: provider.name, modelId: model, operation: 'compact', promptTokens: res.usage.prompt_tokens, completionTokens: res.usage.completion_tokens, reasoningTokens: res.usage.reasoning_tokens, cachedTokens: res.usage.cached_tokens, savedTokensEstimate: Math.max(0, beforeTokens - estimateTextTokens(summary)), isEstimated: res.usage.is_estimated, latencyMs: res.latencyMs });
    } catch (_) { summary = extractiveSummary(conv.rolling_summary, toCompact); }
  } else summary = extractiveSummary(conv.rolling_summary, toCompact);

  const afterTokens = estimateTextTokens(summary);
  const mark = db.prepare('UPDATE messages SET is_compacted=1 WHERE id=?');
  for (const r of toCompact) mark.run(r.id);
  db.prepare("UPDATE conversations SET rolling_summary=?, summary_up_to_message_id=?, updated_at=datetime('now') WHERE id=?").run(summary, toCompact[toCompact.length - 1].id, conversationId);
  return { compacted: true, compactedCount: toCompact.length, remainingCount: activeRows.length - toCompact.length, beforeTokens, afterTokens, savedTokens: Math.max(0, beforeTokens - afterTokens), summary };
}

function extractiveSummary(prev, rows) {
  const lines = prev ? [prev] : [];
  for (const r of rows.slice(-10)) { const s = String(r.content || '').replace(/\s+/g, ' ').trim().slice(0, 150); if (s) lines.push(`- ${r.role}: ${s}`); }
  return lines.join('\n').slice(0, 2000);
}

/**
 * Starts a DETACHED 24x7 background agent task!
 * Returns immediately with { taskId, alreadyRunning } while the task runs on the server.
 */
function startBackgroundAgentTurn({
  conversationId, userMessage, attachments = [], providerId = null, modelId = null,
  mode = null, visionEnabled = null, reasoningEnabled = null, reasoningEffort = null,
  forcedSkills = [], activeFile = null,
}) {
  if (activeTasks.has(conversationId)) {
    return { started: false, alreadyRunning: true, taskId: activeTasks.get(conversationId).taskId };
  }

  const db = getDb();
  const conv = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
  if (!conv) throw new Error('Conversation not found');
  const provider = getProviderInternal(providerId || conv.provider_id);
  if (!provider) throw new Error('No AI provider configured. Open Providers settings.');
  const resolvedModel = modelId || conv.model_id || provider.default_model;
  if (!resolvedModel) throw new Error('No model selected.');

  const taskId = `task-${crypto.randomUUID().slice(0, 8)}`;
  const controller = new AbortController();
  const task = {
    taskId,
    controller,
    startedAt: new Date().toISOString(),
    subscribers: new Set(),
    live: { step: 0, model: resolvedModel, focusText: 'Starting task…', statusText: 'Starting...', text: '', reasoning: '', toolCalls: [] },
  };
  activeTasks.set(conversationId, task);

  db.prepare("UPDATE conversations SET status='running', active_task_id=?, updated_at=datetime('now') WHERE id=?").run(taskId, conversationId);

  const emit = (event, data) => {
    // Keep live snapshot updated so refreshing clients catch right up
    if (event === 'assistant_start') {
      task.live.step = data.step;
      task.live.model = data.model;
      task.live.statusText = `Step ${data.step} • Generating…`;
      task.live.text = '';
      task.live.reasoning = '';
      task.live.toolCalls = [];
    } else if (event === 'focus_update') {
      task.live.focusText = data.focus || '';
      task.live.statusText = data.focus || task.live.statusText;
    } else if (event === 'status') {
      task.live.statusText = data.text || '';
    } else if (event === 'text_delta') {
      task.live.text += data.delta || '';
    } else if (event === 'reasoning_delta') {
      task.live.reasoning += data.delta || '';
    } else if (event === 'tool_start') {
      task.live.statusText = `Running ${data.name}…`;
      task.live.toolCalls.push({ id: data.id, name: data.name, arguments: data.arguments, status: 'running', result: '', durationMs: 0 });
    } else if (event === 'tool_result') {
      const tc = task.live.toolCalls.find((x) => x.id === data.id);
      if (tc) { tc.status = data.status; tc.result = data.result; tc.durationMs = data.durationMs; }
    }
    for (const fn of task.subscribers) {
      try { fn(event, data); } catch (_) {}
    }
  };

  // Run completely detached (do NOT await in HTTP request handler!)
  (async () => {
    const resolvedMode = mode || conv.mode || 'agent';
    const resolvedVision = visionEnabled !== null ? Boolean(visionEnabled) : Boolean(conv.vision_enabled);
    const resolvedReasoning = reasoningEnabled !== null ? Boolean(reasoningEnabled) : Boolean(conv.reasoning_enabled);
    const resolvedEffort = reasoningEffort || conv.reasoning_effort || 'medium';
    const maxSteps = Math.min(40, Math.max(1, Number(getSetting('agent.max_steps', '25')) || 25));
    const maxRetries = Math.min(6, Math.max(0, Number(getSetting('agent.retry_attempts', '4')) || 4));
    let lastAssistantMsgId = null;
    let step = 0;
    let finalStatus = 'idle';

    try {
      db.prepare("UPDATE conversations SET provider_id=?, model_id=?, mode=?, vision_enabled=?, reasoning_enabled=?, reasoning_effort=?, updated_at=datetime('now') WHERE id=?")
        .run(provider.id, resolvedModel, resolvedMode, resolvedVision ? 1 : 0, resolvedReasoning ? 1 : 0, resolvedEffort, conversationId);

      let projectRootRel = '.';
      if (conv.project_id) {
        const proj = db.prepare('SELECT root_rel_path FROM projects WHERE id=?').get(conv.project_id);
        if (proj) projectRootRel = proj.root_rel_path;
      }

      const userMsgId = crypto.randomUUID();
      db.prepare("INSERT INTO messages (id, conversation_id, role, content, provider_id, model_id, prompt_tokens) VALUES (?, ?, 'user', ?, ?, ?, ?)")
        .run(userMsgId, conversationId, userMessage, provider.id, resolvedModel, estimateTextTokens(userMessage));
      const insAtt = db.prepare('INSERT INTO message_attachments (id, message_id, kind, filename, mime_type, size_bytes, storage_path, workspace_rel_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const att of attachments) insAtt.run(crypto.randomUUID(), userMsgId, att.kind || 'image', att.filename, att.mime_type || 'application/octet-stream', att.size_bytes || 0, att.storage_path || '', att.workspace_rel_path || '');

      if (conv.title === 'New Conversation' && userMessage.trim()) {
        const title = userMessage.trim().replace(/\s+/g, ' ').slice(0, 58);
        db.prepare('UPDATE conversations SET title=? WHERE id=?').run(title, conversationId);
        emit('title_update', { title });
      }
      emit('user_message', { id: userMsgId, content: userMessage, attachments });

      if (getSetting('optimizer.auto_extract_memory', 'true') === 'true') {
        for (const m of captureHeuristicMemories(userMessage, conversationId, resolvedModel, conv.project_id)) emit('memory_saved', m);
      }

      const modelMeta = getModelMeta(provider.id, resolvedModel);
      const ctxWin = modelMeta?.context_window || 128000;
      const pct = Number(getSetting('optimizer.compact_threshold_pct', '65')) || 65;
      if (getSetting('optimizer.auto_compact', 'true') === 'true' && estimateMessagesTokens(buildConversationMessages(conversationId, resolvedVision)) > ctxWin * (pct / 100)) {
        emit('status', { text: 'Auto-compacting older messages to optimize tokens...' });
        const cmp = await compactConversation(conversationId, { providerId: provider.id, modelId: resolvedModel });
        if (cmp.compacted) emit('compacted', cmp);
      }

      // Re-sync skills from both /skills and workspace/.agents/skills so newly unpacked skills load immediately!
      try { syncSkillsFromDisk(); } catch (_) {}
      const memCtx = buildMemoryContextBlock({ query: userMessage, projectId: conv.project_id });
      const skillCtx = buildSkillContextBlock({ userText: userMessage, forcedSlugs: forcedSkills, projectId: conv.project_id });
      const optSaved = (memCtx.tokensSaved || 0) + (skillCtx.tokensSaved || 0);
      if (memCtx.selected.length || skillCtx.loaded.length) {
        emit('context_loaded', { memoriesCount: memCtx.selected.length, memoriesTokens: memCtx.tokensUsed, memoriesSaved: memCtx.tokensSaved, skillsLoaded: skillCtx.loaded.map((s) => ({ slug: s.slug, name: s.name })), skillsCatalogCount: skillCtx.catalogCount, skillsSaved: skillCtx.tokensSaved });
      }

      const tools = getToolDefinitions({ mode: resolvedMode, allowTerminal: getSetting('agent.allow_terminal_tools', 'true') === 'true' });
      const cacheHints = getSetting('optimizer.prompt_cache_hints', 'true') === 'true';
      let supervisorRound = 0;
      let forceXmlTools = !provider.supports_tools;
      let emptyNudgeUsed = false;

      // Outer 24x7 autonomous loop: continues automatically when Supervisor Auto-Pilot is ON!
      outerLoop: while (!controller.signal.aborted) {
        let lastWorkerText = '';
        let workerErrMsg = '';
        let stepsThisRound = 0;
        emptyNudgeUsed = false;

        try {
          while (stepsThisRound < maxSteps && !controller.signal.aborted) {
            stepsThisRound++;
            step++;
            const refreshed = db.prepare('SELECT * FROM conversations WHERE id=?').get(conversationId);
            const systemPrompt = buildSystemPrompt({ conv: refreshed, mode: resolvedMode, projectRootRel, memoryBlock: memCtx.text, skillBlock: skillCtx.text, activeFile, forceXmlTools });
            const rawApiMessages = buildConversationMessages(conversationId, resolvedVision);
            // Token Optimizer: deduplicate repeated identical tool/file outputs in history
            const deduped = cacheService.compressMessagesForCache(rawApiMessages);
            const apiMessages = deduped.messages;
            const dedupeSavedTok = deduped.savedTokens || 0;
            if (deduped.dedupedCount > 0) {
              emit('status', { text: `⚡ Deduplicated ${deduped.dedupedCount} repeated file read(s) (saved ~${dedupeSavedTok} tok)` });
            }

            emit('assistant_start', { step, model: resolvedModel, providerName: provider.name });

            // Persistent SQLite Response Cache for read-only Ask turns (instant hit + 0 API cost!)
            let cacheKey = null;
            let cacheHit = null;
            if (resolvedMode === 'ask' && stepsThisRound === 1 && cacheService.isCacheEnabled()) {
              cacheKey = cacheService.buildCacheKey({
                providerId: provider.id,
                modelId: resolvedModel,
                operation: 'ask',
                systemPrompt,
                messages: apiMessages,
                temperature: 0.2,
              });
              cacheHit = cacheService.lookupCache(cacheKey);
            }

            let response = null;
            let lastErr = null;
            if (cacheHit) {
              emit('status', { text: `⚡ Cache HIT — served instantaneously from SQLite cache (saved ~${cacheHit.hit_saved_tokens} tok, hit #${cacheHit.hits})` });
              if (cacheHit.reasoning_text && resolvedReasoning) emit('reasoning_delta', { step, delta: cacheHit.reasoning_text });
              if (cacheHit.response_text) emit('text_delta', { step, delta: cacheHit.response_text });
              response = {
                text: cacheHit.response_text || '',
                reasoning: cacheHit.reasoning_text || '',
                toolCalls: [],
                latencyMs: 2,
                fromCache: true,
                usage: {
                  prompt_tokens: 0,
                  completion_tokens: 0,
                  reasoning_tokens: 0,
                  cached_tokens: (cacheHit.prompt_tokens || 0) + (cacheHit.completion_tokens || 0),
                  is_estimated: false,
                },
              };
            } else {
              for (let attempt = 0; attempt <= maxRetries; attempt++) {
                if (controller.signal.aborted) break;
                try {
                  response = await streamChatCompletion({
                    provider: forceXmlTools ? { ...provider, supports_tools: false } : provider,
                    model: resolvedModel, systemPrompt, messages: apiMessages, tools,
                    visionEnabled: resolvedVision, reasoningEnabled: resolvedReasoning, reasoningEffort: resolvedEffort,
                    promptCacheHints: cacheHints, signal: controller.signal,
                    onText: (d) => emit('text_delta', { step, delta: d }),
                    onReasoning: (d) => emit('reasoning_delta', { step, delta: d }),
                  });
                  break;
                } catch (err) {
                  lastErr = err;
                  if (err.name === 'AbortError' || controller.signal.aborted) break;
                  if (attempt < maxRetries && isRetryableError(err)) {
                    const waitSec = Math.min(30, 3 * Math.pow(2, attempt));
                    emit('status', { text: `Upstream busy/timeout (${err.message.slice(0, 80)}). Retrying in ${waitSec}s (${attempt + 1}/${maxRetries})…` });
                    await sleep(waitSec * 1000, controller.signal);
                    continue;
                  }
                  throw err;
                }
              }
            }
            if (controller.signal.aborted || !response) {
              if (!controller.signal.aborted && lastErr) throw lastErr;
              break;
            }
            if (cacheKey && !cacheHit && !response.toolCalls?.length && String(response.text || '').trim()) {
              cacheService.storeCache({
                cacheKey, providerId: provider.id, modelId: resolvedModel, operation: 'ask',
                promptPreview: userMessage, responseText: response.text, reasoningText: response.reasoning,
                promptTokens: response.usage.prompt_tokens, completionTokens: response.usage.completion_tokens,
              });
            }

            if (response.toolsUnsupported && !forceXmlTools) {
              forceXmlTools = true;
              emit('status', { text: 'Model rejected native tools schema — switched automatically to XML tool-call fallback.' });
            }

            lastWorkerText = response.text || '';
            const assistantMsgId = crypto.randomUUID();
            lastAssistantMsgId = assistantMsgId;
            let toolCalls = response.toolCalls || [];
            if (!toolCalls.length && (forceXmlTools || !provider.supports_tools || String(response.text || '').includes('<tool_call>'))) {
              toolCalls = parseFallbackXmlToolCalls(response.text);
            }

            db.prepare(`INSERT INTO messages (id, conversation_id, role, content, reasoning_content, provider_id, model_id, prompt_tokens, completion_tokens, reasoning_tokens, cached_tokens, latency_ms, metadata_json) VALUES (?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(assistantMsgId, conversationId, response.text, response.reasoning, provider.id, resolvedModel, response.usage.prompt_tokens, response.usage.completion_tokens, response.usage.reasoning_tokens, response.usage.cached_tokens, response.latencyMs, JSON.stringify({ step, mode: resolvedMode, is_estimated: response.usage.is_estimated }));

            let toolSavedTok = 0;
            const visualToolImages = [];
            if (toolCalls.length && !controller.signal.aborted) {
              const insTc = db.prepare('INSERT INTO tool_calls (id, conversation_id, message_id, tool_call_id, tool_name, arguments_json, result_text, status, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
              const allParallelSafe = toolCalls.length > 1 && toolCalls.every((tc) => PARALLEL_SAFE_TOOLS.has(tc.name) && !tc._parseError);
              if (allParallelSafe) {
                emit('focus_update', { focus: `Running ${toolCalls.length} read calls in parallel…` });
                for (const tc of toolCalls) emit('tool_start', { id: tc.id, name: tc.name, arguments: tc.arguments, messageId: assistantMsgId });
                const results = await Promise.all(
                  toolCalls.map((tc) => executeToolCall({ toolName: tc.name, args: tc.arguments, parseError: tc._parseError || null, context: { conversationId, projectId: conv.project_id, projectRootRel, modelId: resolvedModel, visionEnabled: resolvedVision, emit } }))
                );
                for (let idx = 0; idx < toolCalls.length; idx++) {
                  const tc = toolCalls[idx];
                  const r = results[idx];
                  toolSavedTok += Math.ceil((r.savedChars || 0) / 3.8);
                  if (Array.isArray(r.imageAttachments) && r.imageAttachments.length) visualToolImages.push(...r.imageAttachments);
                  insTc.run(crypto.randomUUID(), conversationId, assistantMsgId, tc.id, tc.name, JSON.stringify(tc.arguments || {}), r.result, r.status, r.durationMs);
                  emit('tool_result', { id: tc.id, name: tc.name, status: r.status, result: r.result, durationMs: r.durationMs, changedFiles: r.changedFiles });
                }
              } else {
                for (const tc of toolCalls) {
                  if (controller.signal.aborted) break;
                  emit('tool_start', { id: tc.id, name: tc.name, arguments: tc.arguments, messageId: assistantMsgId });
                  const r = await executeToolCall({ toolName: tc.name, args: tc.arguments, parseError: tc._parseError || null, context: { conversationId, projectId: conv.project_id, projectRootRel, modelId: resolvedModel, visionEnabled: resolvedVision, emit } });
                  toolSavedTok += Math.ceil((r.savedChars || 0) / 3.8);
                  if (Array.isArray(r.imageAttachments) && r.imageAttachments.length) {
                    visualToolImages.push(...r.imageAttachments);
                  }
                  insTc.run(crypto.randomUUID(), conversationId, assistantMsgId, tc.id, tc.name, JSON.stringify(tc.arguments || {}), r.result, r.status, r.durationMs);
                  emit('tool_result', { id: tc.id, name: tc.name, status: r.status, result: r.result, durationMs: r.durationMs, changedFiles: r.changedFiles });
                }
              }
            }

            if (visualToolImages.length && !controller.signal.aborted) {
              const imgMsgId = crypto.randomUUID();
              const labels = visualToolImages.map((im) => im.workspace_rel_path || im.filename).join(', ');
              const imgNote = `[Visual image output from read_file: ${labels}]`;
              db.prepare("INSERT INTO messages (id, conversation_id, role, content, provider_id, model_id, prompt_tokens, metadata_json) VALUES (?, ?, 'user', ?, ?, ?, ?, ?)")
                .run(imgMsgId, conversationId, imgNote, provider.id, resolvedModel, visualToolImages.length * 425, JSON.stringify({ tool_visual: true }));
              const insImgAtt = db.prepare('INSERT INTO message_attachments (id, message_id, kind, filename, mime_type, size_bytes, storage_path, workspace_rel_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
              const emittedAtts = [];
              for (const im of visualToolImages) {
                const attId = crypto.randomUUID();
                insImgAtt.run(attId, imgMsgId, 'image', im.filename, im.mime_type, im.size_bytes, im.storage_path, im.workspace_rel_path || '');
                emittedAtts.push({ id: attId, kind: 'image', filename: im.filename, mime_type: im.mime_type, size_bytes: im.size_bytes, url: `/api/chat/attachments/${attId}` });
              }
              emit('user_message', { id: imgMsgId, content: imgNote, attachments: emittedAtts });
            }

            const totalSavedThisStep = (step === 1 ? optSaved : 0) + toolSavedTok + dedupeSavedTok + (response.fromCache ? response.usage.cached_tokens : 0);
            const uRec = recordTokenUsage({
              conversationId, messageId: assistantMsgId, providerId: provider.id, providerName: provider.name, modelId: resolvedModel,
              operation: response.fromCache ? 'cache_hit' : 'chat', promptTokens: response.usage.prompt_tokens, completionTokens: response.usage.completion_tokens,
              reasoningTokens: response.usage.reasoning_tokens, cachedTokens: response.usage.cached_tokens,
              savedTokensEstimate: totalSavedThisStep, isEstimated: response.usage.is_estimated,
              latencyMs: response.latencyMs, toolCallsCount: toolCalls.length,
              customPricing: modelMeta ? { input: modelMeta.input_price_per_1m, output: modelMeta.output_price_per_1m } : null,
            });
            emit('usage', { step, messageId: assistantMsgId, ...response.usage, from_cache: Boolean(response.fromCache), total_tokens: uRec.totalTokens, cost_usd: uRec.cost, saved_tokens: totalSavedThisStep, context_window: ctxWin, latency_ms: response.latencyMs });

            // Empty-output nudge: some reasoning models stop after thinking with empty text and zero tool calls!
            if (!toolCalls.length && !String(response.text || '').trim() && !emptyNudgeUsed && !controller.signal.aborted) {
              emptyNudgeUsed = true;
              const nudgeId = crypto.randomUUID();
              const nudgeText = 'Your previous turn returned no visible response or tool call. Please either call the next required tool or provide your clear final answer now.';
              db.prepare("INSERT INTO messages (id, conversation_id, role, content, provider_id, model_id, prompt_tokens, metadata_json) VALUES (?, ?, 'user', ?, 'system', ?, ?, ?)")
                .run(nudgeId, conversationId, nudgeText, resolvedModel, estimateTextTokens(nudgeText), JSON.stringify({ empty_nudge: true }));
              emit('status', { text: 'Model returned empty output (thinking-only) — nudging to respond or call a tool…' });
              continue;
            }

            if (!toolCalls.length) break;
          }
        } catch (workerErr) {
          if (workerErr.name === 'AbortError' || controller.signal.aborted) break outerLoop;
          const supCfgCheck = supervisorService.getSupervisorConfig();
          if (!supCfgCheck.enabled) throw workerErr;
          workerErrMsg = workerErr.message || String(workerErr);
        }

        if (controller.signal.aborted) break outerLoop;

        // Check if Supervisor Auto-Pilot AI is enabled right now (read live from DB so toggling ON/OFF works mid-task!)
        const supCfg = supervisorService.getSupervisorConfig();
        if (!supCfg.enabled) break outerLoop;

        supervisorRound++;
        if (supervisorRound > supCfg.max_rounds) {
          const logEntry = supervisorService.logSupervisorEvent({
            conversationId, round: supervisorRound - 1, decision: 'MAX_ROUNDS',
            reason: `Reached max supervisor rounds (${supCfg.max_rounds}).`, forwardedReply: '',
            modelId: supCfg.model_id,
          });
          emit('supervisor_event', { phase: 'max_rounds', ...logEntry });
          break outerLoop;
        }

        emit('supervisor_event', { phase: 'checking', round: supervisorRound, maxRounds: supCfg.max_rounds, model: supCfg.model_id, text: `Supervisor AI (${supCfg.model_id}) reading Worker output & checking goal (Round ${supervisorRound}/${supCfg.max_rounds})…` });

        let supRes;
        try {
          supRes = await supervisorService.evaluateWorkerOutput({
            conversationId, projectRootRel, workerText: lastWorkerText, workerError: workerErrMsg,
            round: supervisorRound, signal: controller.signal,
          });
        } catch (supErr) {
          if (supErr.name === 'AbortError' || controller.signal.aborted) break outerLoop;
          const errLog = supervisorService.logSupervisorEvent({
            conversationId, round: supervisorRound, decision: 'ERROR',
            reason: `Supervisor AI error: ${supErr.message}`,
            workerOutputPreview: lastWorkerText.slice(0, 600),
            forwardedReply: '', modelId: supCfg.model_id,
          });
          emit('supervisor_event', { phase: 'error', round: supervisorRound, maxRounds: supCfg.max_rounds, reason: supErr.message, ...errLog });
          break outerLoop;
        }

        if (supRes.decision === 'DONE') {
          emit('supervisor_event', { phase: 'done', round: supervisorRound, maxRounds: supCfg.max_rounds, decision: 'DONE', reason: supRes.reason, workerOutputPreview: supRes.workerOutputPreview, filesFound: supRes.fileCheck.matched });
          break outerLoop;
        }

        // Forward Supervisor AI's answer/instruction straight back to Worker AI as the next turn!
        emit('supervisor_event', { phase: 'forward', round: supervisorRound, maxRounds: supCfg.max_rounds, decision: supRes.decision, reason: supRes.reason, workerOutputPreview: supRes.workerOutputPreview, reply: supRes.reply, filesFound: supRes.fileCheck.matched });

        const supMsgText = `[Supervisor AI — Round ${supervisorRound}/${supCfg.max_rounds} | ${supRes.decision}]\n${supRes.reply}`;
        const supMsgId = crypto.randomUUID();
        db.prepare("INSERT INTO messages (id, conversation_id, role, content, provider_id, model_id, prompt_tokens, metadata_json) VALUES (?, ?, 'user', ?, 'supervisor', ?, ?, ?)")
          .run(supMsgId, conversationId, supMsgText, supCfg.model_id, estimateTextTokens(supMsgText), JSON.stringify({ supervisor: true, round: supervisorRound, decision: supRes.decision }));
        emit('user_message', { id: supMsgId, content: supMsgText, attachments: [] });

        // Keep context lean across long multi-round autonomous runs!
        if (getSetting('optimizer.auto_compact', 'true') === 'true' && estimateMessagesTokens(buildConversationMessages(conversationId, resolvedVision)) > ctxWin * (pct / 100)) {
          emit('status', { text: 'Auto-compacting older messages before next autonomous round...' });
          const cmp = await compactConversation(conversationId, { providerId: provider.id, modelId: resolvedModel });
          if (cmp.compacted) emit('compacted', cmp);
        }
        await sleep(1500, controller.signal);
      }

      emit('done', { conversationId, lastAssistantMsgId, steps: step, aborted: controller.signal.aborted });
    } catch (err) {
      finalStatus = 'error';
      emit('error', { message: err.message || 'Task failed' });
    } finally {
      activeTasks.delete(conversationId);
      try { db.prepare("UPDATE conversations SET status=?, active_task_id='', updated_at=datetime('now') WHERE id=?").run(finalStatus, conversationId); } catch (_) {}
    }
  })();

  return { started: true, alreadyRunning: false, taskId };
}

module.exports = {
  startBackgroundAgentTurn,
  subscribeToConversation,
  getActiveTaskState,
  listRunningConversations,
  stopConversationRun,
  compactConversation,
};
