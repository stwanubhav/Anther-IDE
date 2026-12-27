'use strict';

const crypto = require('crypto');
const { getDb } = require('../db');
const { decryptSecret, encryptSecret, maskSecret } = require('../utils/security');
const { estimateMessagesTokens, estimateTextTokens } = require('../utils/tokens');

function listProviders({ includeKeys = false } = {}) {
  const db = getDb();
  return db.prepare('SELECT * FROM providers ORDER BY is_default DESC, created_at ASC').all().map((p) => {
    const apiKey = decryptSecret(p.api_key_enc);
    let customHeaders = {};
    try { customHeaders = JSON.parse(p.custom_headers_json || '{}'); } catch (_) {}
    const models = db.prepare('SELECT * FROM models_cache WHERE provider_id = ? ORDER BY is_custom DESC, display_name ASC').all(p.id)
      .map((m) => ({ ...m, supports_vision: Boolean(m.supports_vision), supports_reasoning: Boolean(m.supports_reasoning), supports_tools: Boolean(m.supports_tools), is_custom: Boolean(m.is_custom) }));
    return {
      id: p.id, name: p.name, type: p.type, base_url: p.base_url,
      has_api_key: Boolean(apiKey), api_key_masked: maskSecret(apiKey),
      ...(includeKeys ? { api_key: apiKey } : {}),
      custom_headers: customHeaders, default_model: p.default_model,
      supports_vision: Boolean(p.supports_vision), supports_reasoning: Boolean(p.supports_reasoning),
      supports_tools: Boolean(p.supports_tools), enabled: Boolean(p.enabled), is_default: Boolean(p.is_default),
      models, created_at: p.created_at, updated_at: p.updated_at,
    };
  });
}

function getProviderInternal(providerId) {
  const db = getDb();
  let row = providerId ? db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId) : db.prepare('SELECT * FROM providers WHERE is_default = 1 AND enabled = 1 LIMIT 1').get();
  if (!row) row = db.prepare('SELECT * FROM providers WHERE enabled = 1 ORDER BY is_default DESC LIMIT 1').get();
  if (!row) return null;
  let customHeaders = {};
  try { customHeaders = JSON.parse(row.custom_headers_json || '{}'); } catch (_) {}
  return { ...row, api_key: decryptSecret(row.api_key_enc), custom_headers: customHeaders, supports_vision: Boolean(row.supports_vision), supports_reasoning: Boolean(row.supports_reasoning), supports_tools: Boolean(row.supports_tools), enabled: Boolean(row.enabled), is_default: Boolean(row.is_default) };
}

function saveProvider(data) {
  const db = getDb();
  const isUpdate = Boolean(data.id);
  const name = String(data.name || '').trim();
  const type = ['openai', 'anthropic', 'gemini', 'ollama', 'custom'].includes(data.type) ? data.type : 'openai';
  const baseUrl = String(data.base_url || '').trim().replace(/\/+$/, '');
  if (!name || !baseUrl) throw new Error('Provider name and base URL are required');
  const headersJson = typeof data.custom_headers === 'string' ? data.custom_headers : JSON.stringify(data.custom_headers || {});
  if (data.is_default) db.prepare('UPDATE providers SET is_default = 0').run();

  if (isUpdate) {
    const cur = db.prepare('SELECT * FROM providers WHERE id = ?').get(data.id);
    if (!cur) throw new Error('Provider not found');
    const apiKeyEnc = data.api_key !== undefined && data.api_key !== '' && !String(data.api_key).includes('••••')
      ? encryptSecret(data.api_key.trim())
      : (data.clear_api_key ? '' : cur.api_key_enc);
    db.prepare(`UPDATE providers SET name=?, type=?, base_url=?, api_key_enc=?, custom_headers_json=?, default_model=?, supports_vision=?, supports_reasoning=?, supports_tools=?, enabled=?, is_default=?, updated_at=datetime('now') WHERE id=?`)
      .run(name, type, baseUrl, apiKeyEnc, headersJson, String(data.default_model || cur.default_model || '').trim(),
        data.supports_vision !== undefined ? (data.supports_vision ? 1 : 0) : cur.supports_vision,
        data.supports_reasoning !== undefined ? (data.supports_reasoning ? 1 : 0) : cur.supports_reasoning,
        data.supports_tools !== undefined ? (data.supports_tools ? 1 : 0) : cur.supports_tools,
        data.enabled !== undefined ? (data.enabled ? 1 : 0) : cur.enabled,
        data.is_default !== undefined ? (data.is_default ? 1 : 0) : cur.is_default, data.id);
    return listProviders().find((p) => p.id === data.id);
  }
  const id = `prov-${crypto.randomUUID().slice(0, 8)}`;
  db.prepare(`INSERT INTO providers (id, name, type, base_url, api_key_enc, custom_headers_json, default_model, supports_vision, supports_reasoning, supports_tools, enabled, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, name, type, baseUrl, data.api_key ? encryptSecret(String(data.api_key).trim()) : '', headersJson, String(data.default_model || '').trim(),
      data.supports_vision === false ? 0 : 1, data.supports_reasoning === false ? 0 : 1, data.supports_tools === false ? 0 : 1,
      data.enabled === false ? 0 : 1, data.is_default ? 1 : 0);
  if (data.default_model && data.default_model.trim()) {
    upsertCustomModel(id, { model_id: data.default_model.trim(), display_name: data.default_model.trim(), supports_vision: data.supports_vision !== false, supports_reasoning: data.supports_reasoning !== false, supports_tools: data.supports_tools !== false });
  }
  return listProviders().find((p) => p.id === id);
}

function deleteProvider(id) {
  getDb().prepare('DELETE FROM providers WHERE id = ?').run(id);
  return { deleted: true, id };
}

function upsertCustomModel(providerId, model) {
  const db = getDb();
  const modelId = String(model.model_id || '').trim();
  if (!modelId) throw new Error('Model ID is required');
  const existing = db.prepare('SELECT id FROM models_cache WHERE provider_id=? AND model_id=?').get(providerId, modelId);
  if (existing) {
    db.prepare(`UPDATE models_cache SET display_name=?, context_window=?, supports_vision=?, supports_reasoning=?, supports_tools=?, input_price_per_1m=?, output_price_per_1m=?, is_custom=1 WHERE id=?`)
      .run(model.display_name || modelId, Number(model.context_window) || 128000, model.supports_vision === false ? 0 : 1, model.supports_reasoning ? 1 : 0, model.supports_tools === false ? 0 : 1, Number(model.input_price_per_1m) || 0, Number(model.output_price_per_1m) || 0, existing.id);
    return db.prepare('SELECT * FROM models_cache WHERE id = ?').get(existing.id);
  }
  const id = crypto.randomUUID();
  db.prepare(`INSERT INTO models_cache (id, provider_id, model_id, display_name, context_window, supports_vision, supports_reasoning, supports_tools, input_price_per_1m, output_price_per_1m, is_custom) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
    .run(id, providerId, modelId, model.display_name || modelId, Number(model.context_window) || 128000, model.supports_vision === false ? 0 : 1, model.supports_reasoning ? 1 : 0, model.supports_tools === false ? 0 : 1, Number(model.input_price_per_1m) || 0, Number(model.output_price_per_1m) || 0);
  return db.prepare('SELECT * FROM models_cache WHERE id = ?').get(id);
}

function deleteModel(id) {
  getDb().prepare('DELETE FROM models_cache WHERE id = ?').run(id);
  return { deleted: true };
}

function getModelMeta(providerId, modelId) {
  return getDb().prepare('SELECT * FROM models_cache WHERE provider_id=? AND model_id=?').get(providerId, modelId);
}

function buildAuthHeaders(provider) {
  const headers = { 'Content-Type': 'application/json', ...(provider.custom_headers || {}) };
  if (provider.type === 'anthropic') {
    if (provider.api_key) headers['x-api-key'] = provider.api_key;
    headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
  } else if (provider.type !== 'gemini') {
    if (provider.api_key) headers['Authorization'] = `Bearer ${provider.api_key}`;
    if (provider.base_url.includes('openrouter.ai')) {
      headers['HTTP-Referer'] = headers['HTTP-Referer'] || 'http://localhost:26321';
      headers['X-Title'] = headers['X-Title'] || 'Aether IDE';
    }
  }
  return headers;
}

async function fetchModelsFromProvider(providerId) {
  const provider = getProviderInternal(providerId);
  if (!provider) throw new Error('Provider not found');
  const headers = buildAuthHeaders(provider);
  let models = [];
  if (provider.type === 'ollama') {
    const res = await fetch(`${provider.base_url}/api/tags`, { headers, signal: AbortSignal.timeout(12000) });
    if (!res.ok) throw new Error(`Ollama failed (${res.status}): ${await res.text()}`);
    models = ((await res.json()).models || []).map((m) => ({ model_id: m.name, display_name: m.name, context_window: 32000, supports_vision: /llava|vision|gemma3|vl/i.test(m.name), supports_reasoning: /r1|qwq|think|reason|deepseek/i.test(m.name), supports_tools: true }));
  } else if (provider.type === 'gemini') {
    const res = await fetch(`${provider.base_url}/models${provider.api_key ? `?key=${encodeURIComponent(provider.api_key)}` : ''}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Gemini failed (${res.status}): ${await res.text()}`);
    models = ((await res.json()).models || []).filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map((m) => {
      const id = String(m.name || '').replace(/^models\//, '');
      return { model_id: id, display_name: m.displayName || id, context_window: m.inputTokenLimit || 128000, supports_vision: true, supports_reasoning: /2\.5|thinking|reason|gemini-[34]/i.test(id), supports_tools: true };
    });
  } else if (provider.type === 'anthropic') {
    const res = await fetch(`${provider.base_url}/v1/models`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Anthropic failed (${res.status}): ${await res.text()}`);
    models = ((await res.json()).data || []).map((m) => ({ model_id: m.id, display_name: m.display_name || m.id, context_window: 200000, supports_vision: true, supports_reasoning: /claude-(3-7|sonnet-4|opus-4|4|5)/i.test(m.id), supports_tools: true }));
  } else {
    const url = provider.base_url.endsWith('/models') ? provider.base_url : `${provider.base_url}/models`;
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Models fetch failed (${res.status}): ${await res.text()}`);
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data.data || data.models || []);
    models = list.slice(0, 250).map((m) => {
      const id = m.id || m.name;
      const pricing = m.pricing || {};
      return {
        model_id: id, display_name: m.name || id, context_window: m.context_length || m.context_window || 128000,
        supports_vision: Boolean(m.architecture?.modality?.includes('image') || /gpt-4o|gpt-4\.1|gpt-6|claude|gemini|vision|vl|pixtral|llava/i.test(id)),
        supports_reasoning: /r1|o1|o3|o4|reason|think|qwq|2\.5-pro|sonnet-4|opus|gemini-4|gpt-6|deepseek-v4/i.test(id),
        supports_tools: true,
        input_price_per_1m: pricing.prompt ? Number(pricing.prompt) * 1e6 : 0,
        output_price_per_1m: pricing.completion ? Number(pricing.completion) * 1e6 : 0,
      };
    });
  }
  const db = getDb();
  const upsert = db.prepare(`INSERT INTO models_cache (id, provider_id, model_id, display_name, context_window, supports_vision, supports_reasoning, supports_tools, input_price_per_1m, output_price_per_1m, is_custom, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, datetime('now')) ON CONFLICT(provider_id, model_id) DO UPDATE SET display_name=excluded.display_name, context_window=excluded.context_window, supports_vision=excluded.supports_vision, supports_reasoning=excluded.supports_reasoning, fetched_at=datetime('now')`);
  for (const m of models) {
    if (m.model_id) upsert.run(crypto.randomUUID(), provider.id, m.model_id, m.display_name || m.model_id, m.context_window || 128000, m.supports_vision ? 1 : 0, m.supports_reasoning ? 1 : 0, m.supports_tools ? 1 : 0, m.input_price_per_1m || 0, m.output_price_per_1m || 0);
  }
  return { count: models.length, models: listProviders().find((p) => p.id === provider.id)?.models || [] };
}

async function* readSSEStream(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          yield data;
        }
      }
    }
    if (buffer.trim().startsWith('data:')) {
      const data = buffer.trim().slice(5).trim();
      if (data && data !== '[DONE]') yield data;
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

function createThinkTagSplitter(onText, onReasoning) {
  let inThink = false, pending = '';
  return {
    push(chunk) {
      if (!chunk) return;
      pending += chunk;
      while (pending.length > 0) {
        if (!inThink) {
          const i = pending.indexOf('<think>');
          if (i === -1) { const k = Math.max(0, pending.length - 6); if (k > 0) { onText(pending.slice(0, k)); pending = pending.slice(k); } break; }
          if (i > 0) onText(pending.slice(0, i));
          pending = pending.slice(i + 7); inThink = true;
        } else {
          const i = pending.indexOf('</think>');
          if (i === -1) { const k = Math.max(0, pending.length - 7); if (k > 0) { onReasoning(pending.slice(0, k)); pending = pending.slice(k); } break; }
          if (i > 0) onReasoning(pending.slice(0, i));
          pending = pending.slice(i + 8); inThink = false;
        }
      }
    },
    flush() { if (!pending) return; if (inThink) onReasoning(pending); else onText(pending); pending = ''; },
  };
}

function isRetryableError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return /429|500|502|503|504|busy|queue|overload|timeout|timed out|rate limit|econnreset|socket hang up|fetch failed/i.test(msg);
}

/**
 * Merges consecutive messages sharing the same role into a single message with content blocks.
 * Prevents HTTP 400 errors on Anthropic & Gemini when multiple tool_results or visual follow-ups occur back-to-back.
 */
function mergeConsecutiveBlocks(apiMsgs, roleKey = 'role', partsKey = 'content') {
  const merged = [];
  for (const m of apiMsgs) {
    const rawBlocks = Array.isArray(m[partsKey]) ? m[partsKey] : [{ type: 'text', text: String(m[partsKey] || '') }];
    const blocks = rawBlocks.filter((b) => !(b && b.type === 'text' && !b.text && rawBlocks.length > 1));
    if (!blocks.length) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev[roleKey] === m[roleKey]) {
      prev[partsKey] = [...prev[partsKey], ...blocks].filter((b) => !(b && b.type === 'text' && !b.text));
      if (!prev[partsKey].length) prev[partsKey] = [{ type: 'text', text: ' ' }];
    } else {
      merged.push({ ...m, [partsKey]: blocks });
    }
  }
  return merged;
}

/** Strips JSON schema keywords rejected by strict providers (e.g., Gemini). */
function sanitizeToolSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeToolSchema);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default') continue;
    out[k] = sanitizeToolSchema(v);
  }
  return out;
}

function parseToolArgsSafe(raw) {
  if (raw && typeof raw === 'object') return { args: raw, parseError: null };
  const str = String(raw ?? '').trim();
  if (!str) return { args: {}, parseError: null };
  try {
    const parsed = JSON.parse(str);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { args: parsed, parseError: null };
    return { args: {}, parseError: `Tool arguments must be a JSON object, got ${Array.isArray(parsed) ? 'array' : typeof parsed}.` };
  } catch (err) {
    return { args: {}, parseError: `Invalid JSON arguments (${err.message}). Raw snippet: ${str.slice(0, 180)}` };
  }
}

async function streamChatCompletion({
  provider, model, systemPrompt = '', messages = [], tools = [],
  visionEnabled = true, reasoningEnabled = true, reasoningEffort = 'medium',
  promptCacheHints = true, temperature = 0.2, maxTokens = 4096,
  signal = null, onText = () => {}, onReasoning = () => {},
}) {
  if (!provider) throw new Error('No AI provider configured. Open Providers settings.');
  if (provider.type !== 'ollama' && !provider.api_key) {
    throw new Error(`API key missing for "${provider.name}". Open Providers settings to add it.`);
  }
  const startTime = Date.now();
  const useVision = Boolean(visionEnabled && provider.supports_vision);
  const useReasoning = Boolean(reasoningEnabled && provider.supports_reasoning);
  const useTools = Boolean(tools.length && provider.supports_tools);

  const sanitized = messages.map((m) => {
    if (!Array.isArray(m.content) || useVision) return m;
    const textParts = m.content.filter((p) => p.type === 'text').map((p) => p.text);
    const imgCount = m.content.filter((p) => p.type === 'image_url' || p.type === 'image').length;
    if (imgCount > 0) textParts.push(`[${imgCount} image(s) omitted — Image/Vision toggle is OFF]`);
    return { ...m, content: textParts.join('\n') };
  });

  const estPrompt = estimateTextTokens(systemPrompt) + estimateMessagesTokens(sanitized);
  let res;
  if (provider.type === 'anthropic') {
    res = await callAnthropicStream({ provider, model, systemPrompt, messages: sanitized, tools: useTools ? tools : [], useReasoning, reasoningEffort, promptCacheHints, temperature, maxTokens, signal, onText, onReasoning });
  } else if (provider.type === 'gemini') {
    res = await callGeminiStream({ provider, model, systemPrompt, messages: sanitized, tools: useTools ? tools : [], useReasoning, reasoningEffort, temperature, maxTokens, signal, onText, onReasoning });
  } else if (provider.type === 'ollama') {
    res = await callOllamaStream({ provider, model, systemPrompt, messages: sanitized, tools: useTools ? tools : [], useReasoning, temperature, signal, onText, onReasoning });
  } else {
    res = await callOpenAIStream({ provider, model, systemPrompt, messages: sanitized, tools: useTools ? tools : [], useReasoning, reasoningEffort, temperature, maxTokens, signal, onText, onReasoning });
  }

  const latencyMs = Date.now() - startTime;
  const estComp = estimateTextTokens(res.text) + estimateTextTokens(JSON.stringify(res.toolCalls || []));
  const estReas = estimateTextTokens(res.reasoning);
  const hasExact = res.usage && (res.usage.prompt_tokens > 0 || res.usage.completion_tokens > 0);
  return {
    ...res,
    latencyMs,
    usage: {
      prompt_tokens: hasExact ? res.usage.prompt_tokens : estPrompt,
      completion_tokens: hasExact ? res.usage.completion_tokens : estComp,
      reasoning_tokens: res.usage?.reasoning_tokens || estReas || 0,
      cached_tokens: res.usage?.cached_tokens || 0,
      is_estimated: !hasExact,
    },
  };
}

async function callOpenAIStream({ provider, model, systemPrompt, messages, tools, useReasoning, reasoningEffort, temperature, maxTokens, signal, onText, onReasoning }) {
  const apiMessages = [];
  if (systemPrompt) apiMessages.push({ role: 'system', content: systemPrompt });
  for (const m of messages) {
    if (m.role === 'tool') apiMessages.push({ role: 'tool', tool_call_id: m.tool_call_id || 'call_1', content: String(m.content || '') });
    else if (m.role === 'assistant' && m.tool_calls?.length) {
      apiMessages.push({
        role: 'assistant', content: m.content || null,
        tool_calls: m.tool_calls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments || {}) } })),
      });
    } else apiMessages.push({ role: m.role, content: m.content });
  }
  const body = { model, messages: apiMessages, stream: true, stream_options: { include_usage: true } };
  const isOaiReason = /^(o1|o3|o4|gpt-5)/i.test(model);
  if (!isOaiReason) { body.temperature = temperature; body.max_tokens = maxTokens; } else { body.max_completion_tokens = maxTokens; }
  if (tools.length) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'auto';
  }
  if (useReasoning) {
    if (isOaiReason) body.reasoning_effort = reasoningEffort || 'medium';
    else if (provider.base_url.includes('openrouter.ai')) body.reasoning = { effort: reasoningEffort || 'medium' };
  } else if (provider.base_url.includes('openrouter.ai')) body.reasoning = { enabled: false };

  const endpoint = provider.base_url.endsWith('/chat/completions') ? provider.base_url : `${provider.base_url}/chat/completions`;
  const headers = buildAuthHeaders(provider);
  let toolsUnsupported = false;
  let res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok && res.status === 400) {
    const errText = await res.text().catch(() => '');
    const stripped = { ...body };
    delete stripped.stream_options; delete stripped.reasoning; delete stripped.reasoning_effort;
    if (/temperature/i.test(errText)) delete stripped.temperature;
    res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(stripped), signal });
    // If provider still rejects 400 and tools were sent, retry without native tools (XML fallback kicks in)
    if (!res.ok && res.status === 400 && stripped.tools) {
      delete stripped.tools; delete stripped.tool_choice;
      toolsUnsupported = true;
      res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(stripped), signal });
    }
  }
  if (!res.ok) throw new Error(`Provider error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '', reasoning = '', usage = null;
  const tcMap = new Map();
  const splitter = createThinkTagSplitter((t) => { text += t; onText(t); }, (r) => { reasoning += r; onReasoning(r); });
  for await (const raw of readSSEStream(res)) {
    let chunk; try { chunk = JSON.parse(raw); } catch (_) { continue; }
    if (chunk.error) throw new Error(chunk.error.message || JSON.stringify(chunk.error));
    if (chunk.usage) {
      usage = {
        prompt_tokens: chunk.usage.prompt_tokens || 0,
        completion_tokens: chunk.usage.completion_tokens || 0,
        reasoning_tokens: chunk.usage.completion_tokens_details?.reasoning_tokens || 0,
        cached_tokens: chunk.usage.prompt_tokens_details?.cached_tokens || 0,
      };
    }
    const delta = chunk.choices?.[0]?.delta || {};
    const rc = delta.reasoning_content || delta.reasoning;
    if (typeof rc === 'string' && rc) { reasoning += rc; if (useReasoning) onReasoning(rc); }
    if (typeof delta.content === 'string' && delta.content) splitter.push(delta.content);
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index ?? 0;
        if (!tcMap.has(idx)) tcMap.set(idx, { id: tc.id || `call_${idx}_${Date.now()}`, name: '', arguments: '' });
        const e = tcMap.get(idx);
        if (tc.id) e.id = tc.id;
        if (tc.function?.name) e.name += tc.function.name;
        if (tc.function?.arguments) e.arguments += tc.function.arguments;
      }
    }
  }
  splitter.flush();
  const toolCalls = [...tcMap.values()].map((tc) => {
    const { args, parseError } = parseToolArgsSafe(tc.arguments);
    return { id: tc.id, name: tc.name, arguments: args, ...(parseError ? { _parseError: parseError } : {}) };
  }).filter((tc) => tc.name);
  return { text, reasoning, toolCalls, usage, toolsUnsupported };
}

async function callAnthropicStream({ provider, model, systemPrompt, messages, tools, useReasoning, reasoningEffort, promptCacheHints, temperature, maxTokens, signal, onText, onReasoning }) {
  const apiMsgs = [];
  for (const m of messages) {
    if (m.role === 'tool') apiMsgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id || 'tool_1', content: String(m.content || '') }] });
    else if (m.role === 'assistant' && m.tool_calls?.length) {
      const blocks = [];
      if (m.content) blocks.push({ type: 'text', text: m.content });
      for (const tc of m.tool_calls) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments || {} });
      apiMsgs.push({ role: 'assistant', content: blocks });
    } else if (Array.isArray(m.content)) {
      apiMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content.map((p) => {
        if (p.type === 'image_url' && p.image_url?.url?.startsWith('data:')) {
          const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) return { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } };
        }
        return { type: 'text', text: p.text || '' };
      }) });
    } else apiMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') });
  }
  const mergedMsgs = mergeConsecutiveBlocks(apiMsgs, 'role', 'content');
  const budget = { low: 1024, medium: 2048, high: 4096 }[reasoningEffort] || 2048;
  const body = { model, max_tokens: useReasoning ? Math.max(maxTokens, budget + 1024) : maxTokens, messages: mergedMsgs, stream: true };
  if (systemPrompt) body.system = promptCacheHints ? [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] : systemPrompt;
  if (useReasoning && /claude-(3-7|sonnet-4|opus-4|4|5)/i.test(model)) body.thinking = { type: 'enabled', budget_tokens: budget };
  else body.temperature = temperature;
  if (tools.length) body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));

  const endpoint = provider.base_url.endsWith('/v1/messages') ? provider.base_url : `${provider.base_url}/v1/messages`;
  let res = await fetch(endpoint, { method: 'POST', headers: buildAuthHeaders(provider), body: JSON.stringify(body), signal });
  if (!res.ok && res.status === 400 && body.thinking) {
    delete body.thinking; body.temperature = temperature;
    res = await fetch(endpoint, { method: 'POST', headers: buildAuthHeaders(provider), body: JSON.stringify(body), signal });
  }
  if (!res.ok) throw new Error(`Anthropic error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '', reasoning = '';
  const usage = { prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 };
  const tbMap = new Map();
  for await (const raw of readSSEStream(res)) {
    let e; try { e = JSON.parse(raw); } catch (_) { continue; }
    if (e.type === 'message_start' && e.message?.usage) { usage.prompt_tokens = e.message.usage.input_tokens || 0; usage.cached_tokens = e.message.usage.cache_read_input_tokens || 0; }
    else if (e.type === 'message_delta' && e.usage) usage.completion_tokens = e.usage.output_tokens || usage.completion_tokens;
    else if (e.type === 'content_block_start' && e.content_block?.type === 'tool_use') tbMap.set(e.index, { id: e.content_block.id, name: e.content_block.name, json: '' });
    else if (e.type === 'content_block_delta') {
      const d = e.delta || {};
      if (d.type === 'text_delta' && d.text) { text += d.text; onText(d.text); }
      else if (d.type === 'thinking_delta' && d.thinking) { reasoning += d.thinking; if (useReasoning) onReasoning(d.thinking); }
      else if (d.type === 'input_json_delta' && tbMap.has(e.index)) tbMap.get(e.index).json += d.partial_json || '';
    } else if (e.type === 'error') throw new Error(e.error?.message || 'Anthropic stream error');
  }
  const toolCalls = [...tbMap.values()].map((tb) => {
    const { args, parseError } = parseToolArgsSafe(tb.json);
    return { id: tb.id, name: tb.name, arguments: args, ...(parseError ? { _parseError: parseError } : {}) };
  }).filter((tc) => tc.name);
  return { text, reasoning, toolCalls, usage };
}

async function callGeminiStream({ provider, model, systemPrompt, messages, tools, useReasoning, reasoningEffort, temperature, maxTokens, signal, onText, onReasoning }) {
  const contents = [];
  for (const m of messages) {
    if (m.role === 'tool') contents.push({ role: 'user', parts: [{ functionResponse: { name: m.name || 'tool', response: { result: String(m.content || '') } } }] });
    else if (m.role === 'assistant' && m.tool_calls?.length) {
      const parts = [];
      if (m.content) parts.push({ text: m.content });
      for (const tc of m.tool_calls) parts.push({ functionCall: { name: tc.name, args: tc.arguments || {} } });
      contents.push({ role: 'model', parts });
    } else if (Array.isArray(m.content)) {
      contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: m.content.map((p) => {
        if (p.type === 'image_url' && p.image_url?.url?.startsWith('data:')) {
          const match = p.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
          if (match) return { inline_data: { mime_type: match[1], data: match[2] } };
        }
        return { text: p.text || '' };
      }) });
    } else contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.content || '') }] });
  }
  const mergedContents = mergeConsecutiveBlocks(contents, 'role', 'parts');
  const body = { contents: mergedContents, generationConfig: { temperature, maxOutputTokens: maxTokens } };
  if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
  if (useReasoning && /2\.5|thinking|gemini-[34]/i.test(model)) body.generationConfig.thinkingConfig = { includeThoughts: true, thinkingBudget: { low: 1024, medium: 4096, high: 8192 }[reasoningEffort] || 4096 };
  else if (!useReasoning && /2\.5-flash/i.test(model)) body.generationConfig.thinkingConfig = { thinkingBudget: 0 };
  if (tools.length) body.tools = [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: sanitizeToolSchema(t.parameters) })) }];

  const clean = model.replace(/^models\//, '');
  const gemUrl = `${provider.base_url}/models/${encodeURIComponent(clean)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(provider.api_key)}`;
  let res = await fetch(gemUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (!res.ok && res.status === 400 && body.generationConfig.thinkingConfig) {
    delete body.generationConfig.thinkingConfig;
    res = await fetch(gemUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  }
  if (!res.ok) throw new Error(`Gemini error (${res.status}): ${(await res.text()).slice(0, 500)}`);

  let text = '', reasoning = '';
  const toolCalls = [];
  let usage = { prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 };
  for await (const raw of readSSEStream(res)) {
    let chunk; try { chunk = JSON.parse(raw); } catch (_) { continue; }
    if (chunk.usageMetadata) usage = { prompt_tokens: chunk.usageMetadata.promptTokenCount || 0, completion_tokens: chunk.usageMetadata.candidatesTokenCount || 0, reasoning_tokens: chunk.usageMetadata.thoughtsTokenCount || 0, cached_tokens: chunk.usageMetadata.cachedContentTokenCount || 0 };
    for (const part of chunk.candidates?.[0]?.content?.parts || []) {
      if (part.thought && part.text) { reasoning += part.text; if (useReasoning) onReasoning(part.text); }
      else if (part.text) { text += part.text; onText(part.text); }
      else if (part.functionCall) toolCalls.push({ id: `gem_${Date.now()}_${toolCalls.length}`, name: part.functionCall.name, arguments: part.functionCall.args || {} });
    }
  }
  return { text, reasoning, toolCalls, usage };
}

async function callOllamaStream({ provider, model, systemPrompt, messages, tools, useReasoning, temperature, signal, onText, onReasoning }) {
  const apiMsgs = [];
  if (systemPrompt) apiMsgs.push({ role: 'system', content: systemPrompt });
  for (const m of messages) {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      apiMsgs.push({
        role: 'assistant',
        content: String(m.content || ''),
        tool_calls: m.tool_calls.map((tc) => ({
          function: {
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? (() => { try { return JSON.parse(tc.arguments); } catch (_) { return {}; } })() : (tc.arguments || {}),
          },
        })),
      });
    } else if (Array.isArray(m.content)) {
      const texts = [], images = [];
      for (const p of m.content) {
        if (p.type === 'text') texts.push(p.text);
        else if (p.type === 'image_url' && p.image_url?.url?.startsWith('data:')) { const b64 = p.image_url.url.split(',')[1]; if (b64) images.push(b64); }
      }
      apiMsgs.push({ role: m.role === 'tool' ? 'user' : m.role, content: texts.join('\n'), ...(images.length ? { images } : {}) });
    } else apiMsgs.push({ role: m.role === 'tool' ? 'tool' : m.role, content: String(m.content || '') });
  }
  const body = { model, messages: apiMsgs, stream: true, options: { temperature } };
  if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  let toolsUnsupported = false;
  let res = await fetch(`${provider.base_url}/api/chat`, { method: 'POST', headers: buildAuthHeaders(provider), body: JSON.stringify(body), signal });
  if (!res.ok && res.status === 400 && body.tools) {
    delete body.tools;
    toolsUnsupported = true;
    res = await fetch(`${provider.base_url}/api/chat`, { method: 'POST', headers: buildAuthHeaders(provider), body: JSON.stringify(body), signal });
  }
  if (!res.ok) throw new Error(`Ollama error (${res.status}): ${(await res.text()).slice(0, 500)}`);
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buf = '', text = '', reasoning = '';
  const toolCalls = [];
  const usage = { prompt_tokens: 0, completion_tokens: 0, reasoning_tokens: 0, cached_tokens: 0 };
  const splitter = createThinkTagSplitter((t) => { text += t; onText(t); }, (r) => { reasoning += r; if (useReasoning) onReasoning(r); });
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
        if (!line) continue;
        let d; try { d = JSON.parse(line); } catch (_) { continue; }
        if (d.message?.thinking) { reasoning += d.message.thinking; if (useReasoning) onReasoning(d.message.thinking); }
        if (d.message?.content) splitter.push(d.message.content);
        if (Array.isArray(d.message?.tool_calls)) {
          for (const tc of d.message.tool_calls) {
            const { args, parseError } = parseToolArgsSafe(tc.function?.arguments);
            toolCalls.push({ id: `ollama_${Date.now()}_${toolCalls.length}`, name: tc.function?.name, arguments: args, ...(parseError ? { _parseError: parseError } : {}) });
          }
        }
        if (d.done) { usage.prompt_tokens = d.prompt_eval_count || 0; usage.completion_tokens = d.eval_count || 0; }
      }
    }
  } finally { try { reader.releaseLock(); } catch (_) {} }
  splitter.flush();
  return { text, reasoning, toolCalls, usage, toolsUnsupported };
}

async function testProviderConnection(providerId, modelOverride = null) {
  const provider = getProviderInternal(providerId);
  if (!provider) throw new Error('Provider not found');
  const model = modelOverride || provider.default_model;
  if (!model) throw new Error('No model selected to test');
  const res = await streamChatCompletion({ provider, model, systemPrompt: 'Reply with exactly: OK', messages: [{ role: 'user', content: 'ping' }], tools: [], visionEnabled: false, reasoningEnabled: false, maxTokens: 20, temperature: 0, signal: AbortSignal.timeout(20000) });
  return { ok: true, reply: res.text.trim().slice(0, 120), latencyMs: res.latencyMs, usage: res.usage };
}

module.exports = {
  listProviders, getProviderInternal, saveProvider, deleteProvider,
  upsertCustomModel, deleteModel, getModelMeta, fetchModelsFromProvider,
  streamChatCompletion, testProviderConnection, isRetryableError,
};
