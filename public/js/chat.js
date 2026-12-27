// 24x7 Detached Background Agent Chat UI
// Refreshing (F5), closing the tab, or disconnecting NEVER aborts a running task!
// Reopening automatically reattaches to /api/chat/conversations/:id/stream.

import { api, esc, formatTokens, formatUsd, toast, getAuthToken } from './api.js';
import { renderMarkdown, enhanceCodeBlocks } from './markdown.js';

export function createChat(state, { onFileChanged, onArtifact, onAgentLog, getFlatFiles }) {
  const messagesEl = document.getElementById('chat-messages');
  const convListEl = document.getElementById('conversations-list');
  const chatTitleEl = document.getElementById('chat-title');
  const chatLiveBadge = document.getElementById('chat-live-badge');
  const bgPill = document.getElementById('bg-running-pill');
  const bgLabel = document.getElementById('bg-running-label');
  const inputEl = document.getElementById('chat-input');
  const sendBtn = document.getElementById('btn-send');
  const stopBtn = document.getElementById('btn-stop');
  const modelSelect = document.getElementById('provider-model-select');
  const visionBtn = document.getElementById('btn-toggle-vision');
  const reasoningBtn = document.getElementById('btn-toggle-reasoning');
  const autopilotBtn = document.getElementById('btn-toggle-autopilot');
  const effortSelect = document.getElementById('reasoning-effort');
  const fileInput = document.getElementById('chat-file-input');
  const attBar = document.getElementById('composer-attachments');
  const popup = document.getElementById('composer-popup');
  const ctxBadges = document.getElementById('context-badges');
  const ctxLabel = document.getElementById('ctx-label');
  const ctxFill = document.getElementById('ctx-bar-fill');
  const topTokenLabel = document.getElementById('top-token-label');
  const planCard = document.getElementById('task-plan-card');
  const planTitle = document.getElementById('task-plan-title');
  const planProgress = document.getElementById('task-plan-progress');
  const planSteps = document.getElementById('task-plan-steps');
  const focusBar = document.getElementById('live-focus-bar');
  const focusTextEl = document.getElementById('live-focus-text');
  const focusTimerEl = document.getElementById('live-focus-timer');
  const planProgressBar = document.getElementById('plan-progress-bar');
  const convFilterInput = document.getElementById('conv-filter-input');
  const topAutoPill = document.getElementById('btn-top-autopilot');
  const topAutoDot = document.getElementById('autopilot-dot');
  const topAutoLabel = document.getElementById('autopilot-label');
  const statusAuto = document.getElementById('status-autopilot');
  const statusModel = document.getElementById('status-model');

  let streamAbort = null;
  let running = false;
  let currentBlock = null;
  let rawText = '', rawReasoning = '';
  let pendingAttachments = [], forcedSkills = [];
  let visionEnabled = true, reasoningEnabled = true, currentMode = 'agent';
  let autoPilotConfig = null;
  let elapsedInterval = null, elapsedStartMs = 0;

  function startElapsedTimer() {
    if (elapsedInterval) return;
    elapsedStartMs = Date.now();
    if (focusTimerEl) focusTimerEl.textContent = '0:00';
    elapsedInterval = setInterval(() => {
      if (!focusTimerEl) return;
      const s = Math.max(0, Math.floor((Date.now() - elapsedStartMs) / 1000));
      focusTimerEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    }, 1000);
  }
  function stopElapsedTimer() {
    if (elapsedInterval) { clearInterval(elapsedInterval); elapsedInterval = null; }
  }

  function syncAutoPilotUI(cfg) {
    autoPilotConfig = cfg || autoPilotConfig;
    const on = Boolean(autoPilotConfig?.enabled);
    autopilotBtn.classList.toggle('on', on);
    autopilotBtn.title = on
      ? `Auto-Pilot ACTIVE (${autoPilotConfig?.model_id || 'no model'}) — click to turn OFF, Shift+click or /setup to edit`
      : 'Auto-Pilot OFF — click to enable, Shift+click or /setup to configure';
    topAutoPill?.classList.toggle('active', on);
    topAutoDot?.classList.toggle('amber', on);
    if (topAutoLabel) topAutoLabel.textContent = on ? 'Auto-Pilot ON' : 'Auto-Pilot';
    if (statusAuto) statusAuto.textContent = on ? `Auto-Pilot: ON` : 'Auto-Pilot: OFF';
  }

  async function refreshAutoPilot() {
    try {
      const r = await api('/api/supervisor/config');
      syncAutoPilotUI(r.config);
    } catch (_) {}
  }

  function setRunningUI(isRunning) {
    running = isRunning;
    sendBtn.classList.toggle('hidden', isRunning);
    stopBtn.classList.toggle('hidden', !isRunning);
    chatLiveBadge.classList.toggle('hidden', !isRunning);
    if (isRunning) startElapsedTimer();
    else { stopElapsedTimer(); focusBar?.classList.add('hidden'); }
  }

  function setFocusText(text) {
    if (!focusBar || !focusTextEl) return;
    const t = String(text || '').trim();
    if (!t) { focusBar.classList.add('hidden'); return; }
    focusTextEl.textContent = t;
    focusBar.classList.remove('hidden');
  }

  function updateToggleUI() {
    visionBtn.classList.toggle('on', visionEnabled);
    reasoningBtn.classList.toggle('on', reasoningEnabled);
    effortSelect.style.opacity = reasoningEnabled ? '1' : '0.4';
    document.querySelectorAll('.mode-pill').forEach((p) => p.classList.toggle('active', p.dataset.mode === currentMode));
  }

  function renderAttachmentsBar() {
    if (!pendingAttachments.length && !forcedSkills.length) { attBar.classList.add('hidden'); attBar.innerHTML = ''; return; }
    attBar.classList.remove('hidden');
    attBar.innerHTML = [
      ...pendingAttachments.map((a, i) => `<span class="att-chip">${a.previewUrl ? `<img src="${a.previewUrl}" />` : '📎'}<span>${esc(a.filename.slice(0, 22))}</span><span class="att-remove" data-ra="${i}">×</span></span>`),
      ...forcedSkills.map((s, i) => `<span class="att-chip skill"><span>🛠 /${esc(s)}</span><span class="att-remove" data-rs="${i}">×</span></span>`),
    ].join('');
    attBar.querySelectorAll('[data-ra]').forEach((el) => el.addEventListener('click', () => { pendingAttachments.splice(Number(el.dataset.ra), 1); renderAttachmentsBar(); }));
    attBar.querySelectorAll('[data-rs]').forEach((el) => el.addEventListener('click', () => { forcedSkills.splice(Number(el.dataset.rs), 1); renderAttachmentsBar(); }));
  }

  function populateModelSelector() {
    const prev = modelSelect.value;
    const groups = [];
    for (const p of state.providers || []) {
      if (!p.enabled) continue;
      const models = p.models?.length ? p.models : (p.default_model ? [{ model_id: p.default_model, display_name: p.default_model, supports_vision: p.supports_vision, supports_reasoning: p.supports_reasoning }] : []);
      if (!models.length) continue;
      const tag = p.type === 'ollama' ? 'local' : (p.has_api_key ? 'ready' : 'no key');
      groups.push(`<optgroup label="${esc(p.name)} (${tag})">${models.map((m) => `<option value="${esc(`${p.id}::${m.model_id}`)}">${esc(m.display_name || m.model_id)} ${m.supports_vision ? '👁' : ''}${m.supports_reasoning ? '🧠' : ''}</option>`).join('')}</optgroup>`);
    }
    modelSelect.innerHTML = groups.join('') || `<option value="">Add AI Provider...</option>`;
    if (prev && [...modelSelect.options].some((o) => o.value === prev)) modelSelect.value = prev;
    else if (state.activeConv?.provider_id && state.activeConv?.model_id) {
      const t = `${state.activeConv.provider_id}::${state.activeConv.model_id}`;
      if ([...modelSelect.options].some((o) => o.value === t)) modelSelect.value = t;
    }
    updateStatusModel();
  }

  function getSelectedPM() {
    const v = modelSelect.value || '';
    const i = v.indexOf('::');
    return i === -1 ? { provider_id: null, model_id: null } : { provider_id: v.slice(0, i), model_id: v.slice(i + 2) };
  }
  function updateStatusModel() { const { model_id } = getSelectedPM(); statusModel.textContent = model_id ? `Model: ${model_id}` : 'No model selected'; }

  function renderPlan(plan) {
    if (!plan?.steps?.length) { planCard.classList.add('hidden'); return; }
    planCard.classList.remove('hidden');
    planTitle.textContent = plan.title || 'Task Plan';
    const doneCount = plan.steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
    planProgress.textContent = `${doneCount}/${plan.steps.length}`;
    if (planProgressBar) planProgressBar.style.width = `${Math.round((doneCount / Math.max(1, plan.steps.length)) * 100)}%`;
    planSteps.innerHTML = plan.steps.map((s) => `<li class="${esc(s.status)}"><span>${s.status === 'done' ? '✓' : s.status === 'in_progress' ? '▸' : s.status === 'failed' ? '✕' : s.status === 'skipped' ? '—' : '○'}</span><span>${esc(s.title)}</span></li>`).join('');
  }

  function updateTokenMeter(conv) {
    if (!conv) return;
    const total = (conv.total_prompt_tokens || 0) + (conv.total_completion_tokens || 0) + (conv.total_reasoning_tokens || 0);
    ctxLabel.textContent = `${formatTokens(total)} • ${formatUsd(conv.total_cost_usd)}`;
    topTokenLabel.textContent = `${formatTokens(total)} tok`;
    const pct = Math.min(100, Math.round((total / 128000) * 100));
    ctxFill.style.width = `${pct}%`;
    ctxFill.style.background = pct > 80 ? 'var(--red)' : pct > 55 ? 'var(--amber)' : 'var(--green)';
  }

  function clearEmpty() { messagesEl.querySelector('.chat-empty')?.remove(); }
  function resetEmptyState() {
    messagesEl.innerHTML = `<div class="chat-empty"><div class="chat-empty-icon">✦</div><h3>Give Aether any task — runs 24×7</h3><p>Tasks execute in the background on the server. Close your browser, refresh (F5), or log back in anytime — it keeps working until finished.</p><div class="quick-prompts"><button class="quick-prompt">Inspect this workspace and list all files</button><button class="quick-prompt">Build a clean dashboard.html in workspace</button><button class="quick-prompt">Remember that I prefer clean modular code</button></div></div>`;
    messagesEl.querySelectorAll('.quick-prompt').forEach((b) => b.addEventListener('click', () => { inputEl.value = b.textContent; sendMessage(); }));
  }

  function appendUserBubble(text, attachments = []) {
    clearEmpty();
    const isSup = typeof text === 'string' && text.startsWith('[Supervisor AI —');
    const div = document.createElement('div');
    div.className = `msg-user${isSup ? ' is-supervisor' : ''}`;
    if (attachments.length) {
      const ad = document.createElement('div'); ad.className = 'msg-user-atts';
      for (const a of attachments) {
        if (a.kind === 'image' && (a.url || a.previewUrl)) { const img = document.createElement('img'); img.src = a.url || a.previewUrl; ad.appendChild(img); }
        else { const ch = document.createElement('span'); ch.className = 'att-chip'; ch.textContent = `📎 ${a.filename}`; ad.appendChild(ch); }
      }
      div.appendChild(ad);
    }
    const tn = document.createElement('div'); tn.textContent = text; div.appendChild(tn);
    messagesEl.appendChild(div); messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function createAssistantBlock({ model = '', reasoning = '', content = '', toolCalls = [], footer = '' } = {}) {
    clearEmpty();
    const wrap = document.createElement('div'); wrap.className = 'msg-assistant';
    const head = document.createElement('div'); head.className = 'msg-assistant-head';
    head.innerHTML = `<span class="agent-spark"><svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M12 2.5l1.9 5.9 5.9 1.9-5.9 1.9L12 18.1l-1.9-5.9-5.9-1.9 5.9-1.9z"/></svg></span><strong>Aether</strong>${model ? `<span>${esc(model)}</span>` : ''}<button type="button" class="msg-copy-btn" title="Copy response">Copy</button>`;
    const rd = document.createElement('details'); rd.className = `reasoning-box ${reasoning ? '' : 'hidden'}`;
    rd.innerHTML = `<summary>Thinking process</summary><div class="reasoning-body"></div>`;
    const rb = rd.querySelector('.reasoning-body'); rb.textContent = reasoning || '';
    const tw = document.createElement('div'); tw.style.display = 'flex'; tw.style.flexDirection = 'column'; tw.style.gap = '5px';
    const md = document.createElement('div'); md.className = 'markdown-body';
    if (content) { md.innerHTML = renderMarkdown(content); enhanceCodeBlocks(md); }
    const ft = document.createElement('div'); ft.className = `msg-footer ${footer ? '' : 'hidden'}`; ft.textContent = footer;
    head.querySelector('.msg-copy-btn').addEventListener('click', () => {
      navigator.clipboard.writeText(md.innerText || content || '').then(() => toast('Response copied', 'success', 1200));
    });
    wrap.appendChild(head); wrap.appendChild(rd); wrap.appendChild(tw); wrap.appendChild(md); wrap.appendChild(ft);
    for (const tc of toolCalls) appendToolCard(tw, tc.id || tc.tool_call_id, tc.tool_name || tc.name, tc.arguments || {}, tc.status, tc.result_text || tc.result || '', tc.duration_ms || tc.durationMs || 0);
    messagesEl.appendChild(wrap); messagesEl.scrollTop = messagesEl.scrollHeight;
    return { wrap, reasoningDetails: rd, reasoningBody: rb, toolsWrap: tw, mdDiv: md, footDiv: ft };
  }

  function appendToolCard(container, id, name, args, status = 'running', resultText = '', durationMs = 0) {
    const det = document.createElement('details'); det.className = 'tool-card'; det.dataset.toolId = id;
    det.innerHTML = `<summary><span class="tool-dot"></span><span class="tool-name">${esc(name)}</span><span style="color:var(--text-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;font-family:var(--font-mono)">${esc(JSON.stringify(args || {}).slice(0, 68))}</span><span class="tool-status ${esc(status)}">${status === 'running' ? 'running…' : status === 'success' ? `✓ ${durationMs}ms` : '✕ error'}</span></summary><div class="tool-card-body">${esc(resultText || JSON.stringify(args, null, 2))}</div>`;
    container.appendChild(det);
    return det;
  }

  function appendSystemNote(text) {
    const el = document.createElement('div'); el.className = 'msg-system-note'; el.textContent = text;
    messagesEl.appendChild(el); messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function renderSupervisorCard(p) {
    clearEmpty();
    if (p.phase !== 'checking') messagesEl.querySelector('.supervisor-card.checking')?.remove();
    const card = document.createElement('div');
    const phase = p.phase || 'forward';
    card.className = `supervisor-card ${esc(phase)}`;
    const filesHtml = (p.filesFound || []).length
      ? `<div class="supervisor-files">${p.filesFound.slice(0, 6).map((f) => `<span class="badge green">📄 ${esc(f.path)} (${Math.max(1, Math.round((f.size || 0) / 1024))}KB)</span>`).join('')}</div>`
      : '';
    const workerPrevHtml = p.workerOutputPreview
      ? `<div class="supervisor-card-reply"><strong style="color:var(--cyan)">1. Worker Output:</strong>\n${esc(String(p.workerOutputPreview).slice(0, 320))}</div>`
      : '';
    const replyHtml = p.reply
      ? `<div class="supervisor-card-reply"><strong style="color:var(--amber)">2. Supervisor Reply → Worker:</strong>\n${esc(String(p.reply).slice(0, 480))}</div>`
      : '';
    if (phase === 'checking') {
      card.innerHTML = `<div class="supervisor-card-head"><span>🤖 ${esc(p.text || `Supervisor AI reading Worker output (Round ${p.round}/${p.maxRounds})…`)}</span></div>`;
    } else if (phase === 'done') {
      card.innerHTML = `<div class="supervisor-card-head"><span>✅ Supervisor Verified: TASK DONE</span><span class="badge green">Round ${p.round || 1}${p.maxRounds ? `/${p.maxRounds}` : ''}</span></div>${p.reason ? `<div class="supervisor-card-reason">${esc(p.reason)}</div>` : ''}${workerPrevHtml}${filesHtml}`;
    } else if (phase === 'forward') {
      card.innerHTML = `<div class="supervisor-card-head"><span>🤖 Supervisor → Worker</span><span class="badge amber">${esc(p.decision || 'CONTINUE')} • R${p.round || 1}${p.maxRounds ? `/${p.maxRounds}` : ''}</span></div>${p.reason ? `<div class="supervisor-card-reason">${esc(p.reason)}</div>` : ''}${workerPrevHtml}${replyHtml}${filesHtml}`;
    } else if (phase === 'max_rounds') {
      card.innerHTML = `<div class="supervisor-card-head"><span>⚠ Supervisor Stopped (Max Rounds)</span><span class="badge amber">R${p.round || ''}</span></div><div class="supervisor-card-reason">${esc(p.reason || 'Max rounds reached.')}</div>`;
    } else {
      card.innerHTML = `<div class="supervisor-card-head"><span>⚠ Supervisor Error</span></div><div class="supervisor-card-reason">${esc(p.reason || 'Supervisor AI call failed.')}</div>`;
    }
    messagesEl.appendChild(card);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function disconnectStream() {
    if (streamAbort) { try { streamAbort.abort(); } catch (_) {} streamAbort = null; }
  }

  async function refreshRunningBadge() {
    try {
      const r = await api('/api/chat/running');
      const count = (r.running || []).length;
      bgPill.classList.toggle('hidden', count === 0);
      if (count > 0) bgLabel.textContent = `${count} Running`;
    } catch (_) {}
  }

  // Subscribe/re-attach cleanly to a running 24x7 detached task!
  async function attachStream(convId) {
    disconnectStream();
    const ac = new AbortController();
    streamAbort = ac;
    setRunningUI(true);
    try {
      const headers = {};
      const tok = getAuthToken();
      if (tok) headers['Authorization'] = `Bearer ${tok}`;
      const res = await fetch(`/api/chat/conversations/${convId}/stream`, { headers, signal: ac.signal });
      if (!res.ok) { setRunningUI(false); return; }
      const reader = res.body.getReader(), decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { value, done } = await reader.read(); if (done) break;
        buf += decoder.decode(value, { stream: true });
        let b;
        while ((b = buf.indexOf('\n\n')) !== -1) {
          const chunk = buf.slice(0, b); buf = buf.slice(b + 2);
          let ev = 'message', dataStr = '';
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim();
            else if (line.startsWith('data:')) dataStr += line.slice(5).trim();
          }
          if (!dataStr) continue;
          let payload; try { payload = JSON.parse(dataStr); } catch (_) { continue; }
          handleStreamEvent(ev, payload);
        }
      }
    } catch (e) {
      // Browser closing/switching conversations aborts fetch locally — task keeps running on server!
      if (e.name !== 'AbortError') console.warn('Stream disconnected (task continues on server):', e.message);
    } finally {
      if (streamAbort === ac) { streamAbort = null; }
      refreshRunningBadge();
    }
  }

  function handleStreamEvent(ev, p) {
    switch (ev) {
      case 'idle': setRunningUI(false); break;
      case 'snapshot':
        setRunningUI(true);
        if (p.focusText || p.statusText) setFocusText(p.focusText || p.statusText);
        if (p.text || p.reasoning || (p.toolCalls || []).length) {
          rawText = p.text || ''; rawReasoning = p.reasoning || '';
          currentBlock = createAssistantBlock({ model: p.model || '', reasoning: rawReasoning, content: rawText, toolCalls: p.toolCalls || [] });
          if (rawReasoning) currentBlock.reasoningDetails.open = true;
        }
        break;
      case 'user_message': appendUserBubble(p.content, p.attachments || []); break;
      case 'title_update': chatTitleEl.textContent = p.title; if (state.activeConv) state.activeConv.title = p.title; break;
      case 'focus_update': setFocusText(p.focus); break;
      case 'status': appendSystemNote(p.text); setFocusText(p.text); break;
      case 'compacted': appendSystemNote(`⚡ Compacted ${p.compactedCount} older messages (saved ~${formatTokens(p.savedTokens)} tok)`); break;
      case 'context_loaded': {
        const b = [];
        if (p.memoriesCount) b.push(`<span class="ctx-chip mem">🧠 ${p.memoriesCount} mem</span>`);
        if (p.skillsLoaded?.length) b.push(`<span class="ctx-chip">${p.skillsLoaded.map((s) => s.slug).join(', ')}</span>`);
        const saved = (p.memoriesSaved || 0) + (p.skillsSaved || 0);
        if (saved > 0) b.push(`<span class="ctx-chip save">-${formatTokens(saved)} tok</span>`);
        ctxBadges.innerHTML = b.join('');
        break;
      }
      case 'assistant_start':
        rawText = ''; rawReasoning = '';
        currentBlock = createAssistantBlock({ model: p.model });
        break;
      case 'reasoning_delta':
        if (currentBlock) {
          rawReasoning += p.delta;
          currentBlock.reasoningDetails.classList.remove('hidden');
          currentBlock.reasoningDetails.open = true;
          currentBlock.reasoningBody.textContent = rawReasoning;
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        break;
      case 'text_delta':
        if (currentBlock) {
          rawText += p.delta;
          currentBlock.mdDiv.innerHTML = renderMarkdown(rawText);
          enhanceCodeBlocks(currentBlock.mdDiv);
          messagesEl.scrollTop = messagesEl.scrollHeight;
        }
        break;
      case 'tool_start':
        setFocusText(`Running ${p.name}…`);
        if (currentBlock) appendToolCard(currentBlock.toolsWrap, p.id, p.name, p.arguments || {}, 'running');
        onAgentLog?.({ title: `Tool: ${p.name}`, detail: JSON.stringify(p.arguments || {}) });
        break;
      case 'tool_result':
        if (currentBlock) {
          const card = currentBlock.toolsWrap.querySelector(`[data-tool-id="${CSS.escape(p.id)}"]`);
          if (card) {
            const st = card.querySelector('.tool-status');
            st.className = `tool-status ${p.status}`;
            st.textContent = p.status === 'success' ? `✓ ${p.durationMs}ms` : '✕ error';
            card.querySelector('.tool-card-body').textContent = p.result || '';
          }
        }
        onAgentLog?.({ title: `Result: ${p.name} (${p.status})`, detail: p.result, isError: p.status === 'error' });
        break;
      case 'file_changed': onFileChanged?.(p.path, p.action); break;
      case 'plan_update': renderPlan(p); break;
      case 'artifact': onArtifact?.(p, false); toast(`Artifact: ${p.title}`, 'success'); break;
      case 'memory_saved': toast(`Saved memory: ${p.title}`, 'success', 2500); break;
      case 'supervisor_event':
        renderSupervisorCard(p);
        onAgentLog?.({ title: `Supervisor [${p.phase}]${p.decision ? ` ${p.decision}` : ''}`, detail: p.reason || p.text || '', isError: p.phase === 'error' });
        break;
      case 'usage':
        if (currentBlock) {
          const est = p.is_estimated ? '~' : '';
          currentBlock.footDiv.classList.remove('hidden');
          currentBlock.footDiv.textContent = `${est}${formatTokens(p.prompt_tokens)} in / ${formatTokens(p.completion_tokens)} out${p.reasoning_tokens ? ` / ${formatTokens(p.reasoning_tokens)} think` : ''} • ${formatUsd(p.cost_usd)} • ${(p.latency_ms / 1000).toFixed(1)}s${p.saved_tokens > 0 ? ` • saved ${formatTokens(p.saved_tokens)}` : ''}`;
        }
        if (state.activeConv) {
          state.activeConv.total_prompt_tokens = (state.activeConv.total_prompt_tokens || 0) + (p.prompt_tokens || 0);
          state.activeConv.total_completion_tokens = (state.activeConv.total_completion_tokens || 0) + (p.completion_tokens || 0);
          state.activeConv.total_reasoning_tokens = (state.activeConv.total_reasoning_tokens || 0) + (p.reasoning_tokens || 0);
          state.activeConv.total_cost_usd = (state.activeConv.total_cost_usd || 0) + (p.cost_usd || 0);
          updateTokenMeter(state.activeConv);
        }
        break;
      case 'error': {
        setRunningUI(false);
        const eEl = document.createElement('div'); eEl.className = 'msg-error'; eEl.textContent = `⚠ ${p.message}`;
        messagesEl.appendChild(eEl); messagesEl.scrollTop = messagesEl.scrollHeight;
        loadConversations();
        break;
      }
      case 'done':
        setRunningUI(false);
        if (p.aborted) appendSystemNote('Task stopped by user.');
        else appendSystemNote('✓ Task completed.');
        loadConversations();
        break;
    }
  }

  function renderConversationsList() {
    const q = (convFilterInput?.value || '').trim().toLowerCase();
    const list = q ? (state.conversations || []).filter((c) => `${c.title} ${c.model_id || ''}`.toLowerCase().includes(q)) : (state.conversations || []);
    convListEl.innerHTML = list.map((c) => `
      <div class="conv-item ${state.activeConv?.id === c.id ? 'active' : ''}" data-id="${esc(c.id)}">
        <div class="conv-item-row">
          <span class="conv-item-title">${c.is_running ? '<span style="color:var(--green)">● </span>' : ''}${esc(c.title)}</span>
          <button class="icon-btn-xs" data-del="${esc(c.id)}" title="Delete">×</button>
        </div>
        <div class="conv-item-meta"><span>${esc(c.model_id || 'no model')}</span><span>${c.is_running ? 'running 24×7' : formatTokens((c.total_prompt_tokens || 0) + (c.total_completion_tokens || 0)) + ' tok'}</span></div>
      </div>`).join('') || `<div class="muted-empty" style="padding:10px">${q ? 'No matching conversations.' : 'No conversations yet.'}</div>`;
    convListEl.querySelectorAll('.conv-item').forEach((el) => el.addEventListener('click', (e) => {
      if (e.target.dataset.del) { deleteConv(e.target.dataset.del); return; }
      openConversation(el.dataset.id);
    }));
  }

  async function loadConversations() {
    const d = await api(`/api/chat/conversations?projectId=${encodeURIComponent(state.projectId || '')}`);
    state.conversations = d.conversations || [];
    renderConversationsList();
    refreshRunningBadge();
  }
  convFilterInput?.addEventListener('input', renderConversationsList);
  document.getElementById('task-plan-toggle')?.addEventListener('click', () => planCard?.classList.toggle('collapsed'));

  async function deleteConv(id) {
    if (!confirm('Delete this conversation?')) return;
    await api(`/api/chat/conversations/${id}`, { method: 'DELETE' });
    if (state.activeConv?.id === id) { disconnectStream(); state.activeConv = null; await newConversation(); }
    loadConversations();
  }

  async function newConversation() {
    disconnectStream();
    const { provider_id, model_id } = getSelectedPM();
    const r = await api('/api/chat/conversations', { method: 'POST', body: { project_id: state.projectId, provider_id, model_id, mode: currentMode, vision_enabled: visionEnabled, reasoning_enabled: reasoningEnabled, reasoning_effort: effortSelect.value } });
    state.activeConv = r.conversation; chatTitleEl.textContent = r.conversation.title;
    ctxBadges.innerHTML = ''; renderPlan(null); updateTokenMeter(r.conversation); setRunningUI(false);
    onArtifact?.([], true); resetEmptyState(); await loadConversations();
    return r.conversation;
  }

  async function openConversation(id) {
    disconnectStream();
    const d = await api(`/api/chat/conversations/${id}`);
    state.activeConv = d.conversation; chatTitleEl.textContent = d.conversation.title;
    currentMode = d.conversation.mode || 'agent';
    visionEnabled = Boolean(d.conversation.vision_enabled);
    reasoningEnabled = Boolean(d.conversation.reasoning_enabled);
    effortSelect.value = d.conversation.reasoning_effort || 'medium';
    updateToggleUI();
    if (d.conversation.provider_id && d.conversation.model_id) {
      const t = `${d.conversation.provider_id}::${d.conversation.model_id}`;
      if ([...modelSelect.options].some((o) => o.value === t)) modelSelect.value = t;
    }
    updateStatusModel(); updateTokenMeter(d.conversation); renderPlan(d.plan); onArtifact?.(d.artifacts || [], true);

    messagesEl.innerHTML = '';
    if (!d.messages.length && !d.activeTask?.running) resetEmptyState();
    else {
      for (const m of d.messages) {
        if (m.role === 'user') appendUserBubble(m.content, m.attachments || []);
        else if (m.role === 'assistant') createAssistantBlock({ model: m.model_id || '', reasoning: m.reasoning_content || '', content: m.content || '', toolCalls: m.tool_calls || [], footer: `${formatTokens((m.prompt_tokens || 0) + (m.completion_tokens || 0) + (m.reasoning_tokens || 0))} tok${m.latency_ms ? ` • ${(m.latency_ms / 1000).toFixed(1)}s` : ''}` });
      }
    }
    // Automatically reattach to a running 24x7 task!
    if (d.activeTask?.running) {
      appendSystemNote('● Reconnected to live 24×7 background task…');
      attachStream(id);
    } else setRunningUI(false);
    loadConversations();
  }

  async function uploadChatFiles(files) {
    if (!files?.length) return;
    const fd = new FormData(), previews = [];
    for (const f of Array.from(files)) { fd.append('files', f); previews.push(f.type.startsWith('image/') ? URL.createObjectURL(f) : null); }
    try {
      const r = await api('/api/chat/attachments/upload', { method: 'POST', body: fd });
      r.attachments.forEach((a, i) => pendingAttachments.push({ ...a, previewUrl: previews[i] }));
      renderAttachmentsBar();
    } catch (e) { toast(`Attach failed: ${e.message}`, 'error'); }
  }

  async function sendMessage() {
    if (running) return;
    const text = inputEl.value.trim();
    if (!text && !pendingAttachments.length) return;
    if (text === '/clear') { inputEl.value = ''; await newConversation(); return; }
    if (text === '/compact') { inputEl.value = ''; await compactCurrent(); return; }
    if (text.toLowerCase() === '/setup') { inputEl.value = ''; popup.classList.add('hidden'); window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'supervisor' })); return; }

    const { provider_id, model_id } = getSelectedPM();
    if (!provider_id || !model_id) {
      toast('Configure an AI Provider first!', 'error');
      window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'providers' }));
      return;
    }
    if (!state.activeConv) await newConversation();

    const atts = [...pendingAttachments], skills = [...forcedSkills];
    pendingAttachments = []; forcedSkills = []; renderAttachmentsBar();
    inputEl.value = ''; inputEl.style.height = 'auto'; popup.classList.add('hidden');

    try {
      const res = await api(`/api/chat/conversations/${state.activeConv.id}/send`, {
        method: 'POST',
        body: { message: text, attachments: atts.map(({ previewUrl, ...rest }) => rest), provider_id, model_id, mode: currentMode, vision_enabled: visionEnabled, reasoning_enabled: reasoningEnabled, reasoning_effort: effortSelect.value, forced_skills: skills, active_file: state.activeFile },
      });
      if (res.started || res.alreadyRunning) {
        attachStream(state.activeConv.id);
        loadConversations();
      }
    } catch (e) { toast(e.message, 'error'); }
  }

  async function compactCurrent() {
    if (!state.activeConv) return;
    const { provider_id, model_id } = getSelectedPM();
    const r = await api(`/api/chat/conversations/${state.activeConv.id}/compact`, { method: 'POST', body: { provider_id, model_id } });
    if (r.compacted) { appendSystemNote(`⚡ Compacted ${r.compactedCount} messages (saved ~${formatTokens(r.savedTokens)} tok)`); toast(`Saved ~${formatTokens(r.savedTokens)} tok`, 'success'); }
    else toast(r.reason || 'Already compact', 'info');
  }

  inputEl.addEventListener('input', () => {
    inputEl.style.height = 'auto'; inputEl.style.height = `${Math.min(150, inputEl.scrollHeight)}px`;
    const val = inputEl.value;
    const mAt = val.match(/@([^\s]*)$/), mSl = val.match(/(?:^|\s)\/([^\s]*)$/);
    if (mAt && getFlatFiles) {
      const files = getFlatFiles().filter((f) => f.toLowerCase().includes(mAt[1].toLowerCase())).slice(0, 12);
      if (files.length) { popup.classList.remove('hidden'); popup.innerHTML = files.map((f) => `<div class="popup-item" data-ins="@${esc(f)} "><span>📄 ${esc(f)}</span><span class="sub">file</span></div>`).join(''); return bindPopup(); }
    } else if (mSl) {
      const cmds = [{ key:'setup', label:'/setup', sub:'Auto-Pilot Supervisor AI & Task Tracker', cmd:true }, { key:'compact', label:'/compact', sub:'Compact context', cmd:true }, { key:'clear', label:'/clear', sub:'New chat', cmd:true }, ...(state.skills || []).filter((s) => s.enabled).map((s) => ({ key:s.slug, label:`/${s.slug}`, sub:s.name, skill:s.slug }))].filter((c) => c.key.toLowerCase().includes(mSl[1].toLowerCase())).slice(0, 12);
      if (cmds.length) { popup.classList.remove('hidden'); popup.innerHTML = cmds.map((c) => `<div class="popup-item" data-sk="${esc(c.skill || '')}" data-ins="${c.cmd ? esc(c.label) : ''}"><span>🛠 ${esc(c.label)}</span><span class="sub">${esc(c.sub)}</span></div>`).join(''); return bindPopup(); }
    }
    popup.classList.add('hidden');
  });
  function bindPopup() {
    popup.querySelectorAll('.popup-item').forEach((el) => el.addEventListener('click', () => {
      if (el.dataset.sk) { if (!forcedSkills.includes(el.dataset.sk)) forcedSkills.push(el.dataset.sk); renderAttachmentsBar(); inputEl.value = inputEl.value.replace(/\/[^\s]*$/, ''); }
      else if (el.dataset.ins.startsWith('@')) inputEl.value = inputEl.value.replace(/@[^\s]*$/, el.dataset.ins);
      else inputEl.value = el.dataset.ins;
      popup.classList.add('hidden'); inputEl.focus();
    }));
  }

  sendBtn.addEventListener('click', sendMessage);
  stopBtn.addEventListener('click', async () => { if (state.activeConv) await api(`/api/chat/conversations/${state.activeConv.id}/stop`, { method: 'POST' }); });
  inputEl.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } });
  inputEl.addEventListener('paste', (e) => { const fs = Array.from(e.clipboardData?.items || []).filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean); if (fs.length) uploadChatFiles(fs); });
  document.getElementById('btn-attach-image').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => { uploadChatFiles(e.target.files); e.target.value = ''; });
  visionBtn.addEventListener('click', () => { visionEnabled = !visionEnabled; updateToggleUI(); });
  reasoningBtn.addEventListener('click', () => { reasoningEnabled = !reasoningEnabled; updateToggleUI(); });
  autopilotBtn.addEventListener('click', async (e) => {
    if (e.shiftKey) { window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'supervisor' })); return; }
    try {
      const targetOn = !autoPilotConfig?.enabled;
      if (targetOn && (!autoPilotConfig?.model_id || (autoPilotConfig.provider_type !== 'ollama' && !autoPilotConfig.has_api_key))) {
        toast('Configure Supervisor AI API & Model first (/setup)', 'info');
        window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'supervisor' }));
        return;
      }
      const r = await api('/api/supervisor/toggle', { method: 'POST', body: { enabled: targetOn } });
      syncAutoPilotUI(r.config);
      toast(r.config.enabled ? '🤖 Auto-Pilot Supervisor ENABLED' : 'Auto-Pilot Supervisor paused', r.config.enabled ? 'success' : 'info');
    } catch (err) { toast(err.message, 'error'); }
  });
  autopilotBtn.addEventListener('contextmenu', (e) => { e.preventDefault(); window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'supervisor' })); });
  document.querySelectorAll('.mode-pill').forEach((p) => p.addEventListener('click', () => { currentMode = p.dataset.mode; updateToggleUI(); }));
  modelSelect.addEventListener('change', updateStatusModel);
  document.getElementById('btn-compact-chat').addEventListener('click', compactCurrent);
  document.getElementById('btn-new-chat').addEventListener('click', newConversation);
  document.getElementById('btn-side-new-chat').addEventListener('click', newConversation);
  document.getElementById('btn-manage-providers').addEventListener('click', () => window.dispatchEvent(new CustomEvent('aether:open-modal', { detail: 'providers' })));
  document.getElementById('btn-quick-skill').addEventListener('click', () => { inputEl.value += inputEl.value.endsWith(' ') || !inputEl.value ? '/' : ' /'; inputEl.dispatchEvent(new Event('input')); inputEl.focus(); });
  messagesEl.querySelectorAll('.quick-prompt').forEach((b) => b.addEventListener('click', () => { inputEl.value = b.textContent; sendMessage(); }));

  // Periodically update running badge
  setInterval(refreshRunningBadge, 5000);
  updateToggleUI();

  return {
    populateModelSelector, loadConversations, newConversation, openConversation,
    refreshAutoPilot, syncAutoPilotUI, getSelectedPM,
    mentionFile: (p) => { inputEl.value += `${inputEl.value && !inputEl.value.endsWith(' ') ? ' ' : ''}@${p} `; inputEl.focus(); },
    selectModel: (pid, mid) => { const t = `${pid}::${mid}`; if ([...modelSelect.options].some((o) => o.value === t)) { modelSelect.value = t; updateStatusModel(); } },
  };
}
