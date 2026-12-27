import { api, esc, formatTokens, formatUsd, toast } from './api.js';

export function createWorkspaces(state, { onOpenFile, onRefreshExplorer, onOpenModal, onOpenConversation }) {
  const tabBtns = document.querySelectorAll('.ws-tab');
  const viewEditor = document.getElementById('view-editor');
  const viewPython = document.getElementById('view-python');
  const viewCache = document.getElementById('view-cache');
  const viewAutopilot = document.getElementById('view-autopilot');
  const viewKnowledge = document.getElementById('view-knowledge');
  const appShell = document.getElementById('app-shell');

  let activeTab = 'editor';

  function switchTab(name) {
    activeTab = name;
    tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.wstab === name));
    appShell.classList.toggle('mode-agent-hub', name === 'agent');
    viewEditor?.classList.toggle('hidden', name !== 'editor' && name !== 'agent');
    viewPython?.classList.toggle('hidden', name !== 'python');
    viewCache?.classList.toggle('hidden', name !== 'cache');
    viewAutopilot?.classList.toggle('hidden', name !== 'autopilot');
    viewKnowledge?.classList.toggle('hidden', name !== 'knowledge');
    if (name === 'python') loadPythonLab();
    else if (name === 'cache') loadTokenCacheTab();
    else if (name === 'autopilot') loadAutopilotTab();
    else if (name === 'knowledge') loadKnowledgeTab();
  }

  tabBtns.forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.wstab)));

  // ================= PYTHON LAB TAB =================
  async function loadPythonLab(prefillFile = '') {
    if (!viewPython) return;
    let st;
    try { st = await api('/api/python/status'); }
    catch (e) { viewPython.innerHTML = `<div class="ws-pad"><div class="msg-error">Python status error: ${esc(e.message)}</div></div>`; return; }

    const scripts = st.scripts || [];
    const pkgs = st.packages || [];
    viewPython.innerHTML = `
      <div class="ws-pad">
        <div class="ws-head">
          <div>
            <h2>Python Lab</h2>
            <p>Run workspace <code>.py</code> scripts or quick snippets with isolated packages in <code>${esc(st.pylibsDir || 'pylibs')}</code>.</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="badge ${st.available ? 'green' : 'amber'}">${st.available ? esc(st.version) : 'Python not found'}</span>
            <button id="py-refresh-btn" class="btn btn-ghost btn-sm">Refresh</button>
          </div>
        </div>

        <div class="ws-grid-py">
          <div class="ws-card">
            <div class="ws-card-head">
              <strong>Script Runner</strong>
              <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                <select id="py-file-select" class="ws-select">
                  <option value="">— Inline Snippet —</option>
                  ${scripts.map((s) => `<option value="${esc(s.path)}" ${s.path === prefillFile ? 'selected' : ''}>${esc(s.path)} (${s.size}B)</option>`).join('')}
                </select>
                <button id="py-load-btn" class="btn btn-ghost btn-sm">Load</button>
                <button id="py-save-btn" class="btn btn-ghost btn-sm">Save As…</button>
              </div>
            </div>
            <textarea id="py-code-input" class="py-code-editor" spellcheck="false" placeholder="# Write Python here or load a workspace .py script...&#10;import sys&#10;print('Hello from Aether Python Lab!', sys.version.split()[0])">import sys, os
print("Python:", sys.version.split()[0])
print("Workspace:", os.getcwd())
print("Files:", os.listdir(".")[:20])</textarea>
            <div class="grid-2" style="margin-top:8px">
              <div class="field" style="margin:0"><label>CLI Arguments (optional)</label><input id="py-args-input" type="text" placeholder="e.g. --input data.csv" /></div>
              <div class="field" style="margin:0"><label>Stdin (optional)</label><input id="py-stdin-input" type="text" placeholder="Input piped to script..." /></div>
            </div>
            <div style="display:flex;gap:8px;margin-top:10px;align-items:center">
              <button id="py-run-btn" class="btn btn-primary" ${!st.available ? 'disabled' : ''}>▶ Run Python (Ctrl+Enter)</button>
              <span id="py-run-meta" style="font-size:11.2px;color:var(--text-3);font-family:var(--font-mono)"></span>
            </div>
            <div class="py-output-wrap">
              <div class="py-out-label">OUTPUT (stdout / stderr)</div>
              <pre id="py-output" class="py-output">Click "Run Python" to execute.</pre>
            </div>
          </div>

          <div class="ws-card">
            <div class="ws-card-head"><strong>Isolated Packages (pylibs)</strong><span class="badge cyan">${pkgs.length}</span></div>
            <div style="display:flex;gap:6px;margin-bottom:10px">
              <input id="py-pkg-input" type="text" placeholder="e.g. python-pptx, pillow" style="flex:1;padding:6px 9px;border-radius:6px;border:1px solid var(--border-strong);background:var(--bg-0);color:var(--text-0);font-size:12px" />
              <button id="py-install-btn" class="btn btn-success btn-sm" ${!st.available ? 'disabled' : ''}>pip install</button>
            </div>
            <pre id="py-install-out" class="py-output hidden" style="max-height:110px;margin-bottom:10px"></pre>
            <div class="py-pkg-list">
              ${pkgs.slice(0, 80).map((p) => `<span class="badge" style="margin:2px">${esc(p.name)} <span style="opacity:.6">${esc(p.version)}</span></span>`).join('') || '<div class="muted-empty">No packages detected in pylibs yet.</div>'}
            </div>
          </div>
        </div>
      </div>`;

    const codeEl = viewPython.querySelector('#py-code-input');
    const fileSel = viewPython.querySelector('#py-file-select');
    const outEl = viewPython.querySelector('#py-output');
    const metaEl = viewPython.querySelector('#py-run-meta');

    async function loadSelectedFile() {
      const fp = fileSel.value;
      if (!fp) return;
      try {
        const f = await api(`/api/workspace/file?path=${encodeURIComponent(fp)}&projectId=${encodeURIComponent(state.projectId || '')}`);
        codeEl.value = f.content || '';
        toast(`Loaded ${fp}`, 'success', 1200);
      } catch (e) { toast(e.message, 'error'); }
    }

    async function execPython() {
      const btn = viewPython.querySelector('#py-run-btn');
      btn.disabled = true; btn.textContent = 'Running…';
      outEl.textContent = 'Executing…';
      try {
        const r = await api('/api/python/run', {
          method: 'POST',
          body: {
            code: codeEl.value,
            args: viewPython.querySelector('#py-args-input').value,
            stdin: viewPython.querySelector('#py-stdin-input').value,
          },
        });
        metaEl.textContent = `Exit ${r.exitCode} • ${r.durationMs}ms`;
        metaEl.style.color = r.ok ? 'var(--green)' : '#fda4af';
        const parts = [];
        if (r.stdout) parts.push(r.stdout);
        if (r.stderr) parts.push(`--- STDERR ---\n${r.stderr}`);
        outEl.textContent = parts.join('\n') || '(no output)';
        onRefreshExplorer?.();
      } catch (e) {
        metaEl.textContent = 'Error';
        metaEl.style.color = '#fda4af';
        outEl.textContent = e.message;
      } finally {
        btn.disabled = false; btn.textContent = '▶ Run Python (Ctrl+Enter)';
      }
    }

    viewPython.querySelector('#py-refresh-btn').addEventListener('click', () => loadPythonLab(fileSel.value));
    viewPython.querySelector('#py-load-btn').addEventListener('click', loadSelectedFile);
    fileSel.addEventListener('change', loadSelectedFile);
    viewPython.querySelector('#py-run-btn').addEventListener('click', execPython);
    codeEl.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); execPython(); }
      else if (e.key === 'Tab') { e.preventDefault(); const s = codeEl.selectionStart; codeEl.value = codeEl.value.slice(0, s) + '    ' + codeEl.value.slice(codeEl.selectionEnd); codeEl.selectionStart = codeEl.selectionEnd = s + 4; }
    });
    viewPython.querySelector('#py-save-btn').addEventListener('click', async () => {
      const name = prompt('Save Python script as (inside workspace):', fileSel.value || 'script.py');
      if (!name) return;
      await api('/api/workspace/file', { method: 'PUT', body: { path: name, content: codeEl.value, projectId: state.projectId } });
      toast(`Saved ${name}`, 'success');
      onRefreshExplorer?.();
      loadPythonLab(name);
    });
    viewPython.querySelector('#py-install-btn').addEventListener('click', async () => {
      const pkg = viewPython.querySelector('#py-pkg-input').value.trim();
      if (!pkg) return;
      const btn = viewPython.querySelector('#py-install-btn');
      const io = viewPython.querySelector('#py-install-out');
      btn.disabled = true; btn.textContent = 'Installing…';
      io.classList.remove('hidden'); io.textContent = `Running pip install --target pylibs ${pkg}…`;
      try {
        const r = await api('/api/python/install', { method: 'POST', body: { package: pkg } });
        io.textContent = r.output;
        toast(r.ok ? `Installed ${pkg}!` : `Install failed`, r.ok ? 'success' : 'error');
        if (r.ok) loadPythonLab(fileSel.value);
      } catch (e) { io.textContent = e.message; toast(e.message, 'error'); }
      finally { btn.disabled = false; btn.textContent = 'pip install'; }
    });

    if (prefillFile) await loadSelectedFile();
  }

  // ================= TOKEN & CACHE TAB =================
  async function loadTokenCacheTab() {
    if (!viewCache) return;
    const d = await api('/api/tokens/analytics?days=30');
    const s = d.summary || {}, cfg = d.optimizationConfig || {}, cache = d.cache || {};
    const maxDay = Math.max(1, ...(d.byDay || []).map((x) => x.total_tokens || 0));

    viewCache.innerHTML = `
      <div class="ws-pad">
        <div class="ws-head">
          <div>
            <h2>Token Optimizer &amp; Persistent Cache</h2>
            <p>SQLite response caching, duplicate file-read elimination, prefix-cache hints, and live usage analytics.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button id="tc-refresh" class="btn btn-ghost btn-sm">Refresh</button>
            <button id="tc-clear-cache" class="btn btn-danger btn-sm">Clear Cache (${cache.entry_count || 0})</button>
          </div>
        </div>

        <div class="grid-4" style="margin-bottom:14px">
          <div class="kpi-card"><div class="kpi-label">Total Tokens (30d)</div><div class="kpi-val">${formatTokens(s.total_tokens)}</div><div class="kpi-sub">${s.requests || 0} requests</div></div>
          <div class="kpi-card"><div class="kpi-label">Total Tokens Saved</div><div class="kpi-val" style="color:var(--green)">${formatTokens(s.saved_tokens_estimate)}</div><div class="kpi-sub">${s.savings_pct || 0}% total savings</div></div>
          <div class="kpi-card"><div class="kpi-label">Cache Hits / Hit Rate</div><div class="kpi-val" style="color:var(--cyan)">${cache.total_hits || 0} <span style="font-size:13px;opacity:.75">(${s.cache_hit_rate_pct || 0}%)</span></div><div class="kpi-sub">${formatTokens(cache.total_saved_tokens || 0)} tok from cache</div></div>
          <div class="kpi-card"><div class="kpi-label">Est. Cost (30d)</div><div class="kpi-val">${formatUsd(s.total_cost_usd)}</div><div class="kpi-sub">Cached: ${formatTokens(s.cached_tokens || 0)} tok</div></div>
        </div>

        <div class="grid-2" style="margin-bottom:12px">
          <div class="ws-card">
            <div class="ws-card-head"><strong>Cache &amp; Token Optimizer Controls</strong><span class="badge ${cache.enabled ? 'green' : 'amber'}">${cache.enabled ? 'CACHE ON' : 'CACHE OFF'}</span></div>
            <form id="tc-cfg-form">
              <div class="check-row" style="margin-top:0">
                <label class="check-label"><input type="checkbox" name="enabled" ${cache.enabled ? 'checked' : ''} /> SQLite Response Cache</label>
                <label class="check-label"><input type="checkbox" name="dedupe_tool_reads" ${cfg.dedupe_tool_reads !== false ? 'checked' : ''} /> Dedupe Repeat File Reads</label>
                <label class="check-label"><input type="checkbox" name="prompt_cache_hints" ${cfg.prompt_cache_hints ? 'checked' : ''} /> Prefix Cache Hints</label>
                <label class="check-label"><input type="checkbox" name="auto_compact" ${cfg.auto_compact ? 'checked' : ''} /> Auto-Compact</label>
                <label class="check-label"><input type="checkbox" name="lazy_skill_loading" ${cfg.lazy_skill_loading ? 'checked' : ''} /> Lazy Skills</label>
              </div>
              <div class="grid-2" style="margin-top:8px">
                <div class="field"><label>Cache TTL (hours)</label><input type="number" name="ttl_hours" min="1" max="720" value="${cache.ttl_hours || 24}" /></div>
                <div class="field"><label>Max Cache Entries</label><input type="number" name="max_entries" min="20" max="5000" value="${cache.max_entries || 500}" /></div>
                <div class="field"><label>Memory Budget (tok)</label><input type="number" name="memory_token_budget" value="${cfg.memory_token_budget || 700}" /></div>
                <div class="field"><label>Max History Images</label><input type="number" name="max_history_images" value="${cfg.max_history_images ?? 4}" /></div>
              </div>
              <button type="submit" class="btn btn-primary btn-sm">Save Optimizer &amp; Cache Settings</button>
            </form>
          </div>

          <div class="ws-card">
            <div class="ws-card-head"><strong>Daily Token Usage</strong><span class="badge">30 days</span></div>
            <div class="bar-chart" style="height:150px">
              ${(d.byDay || []).map((x) => `<div class="bar-col" title="${x.day}: ${formatTokens(x.total_tokens)} tok"><div class="bar-fill" style="height:${Math.max(6, Math.round((x.total_tokens / maxDay) * 120))}px"></div><div class="bar-label">${x.day.slice(5)}</div></div>`).join('') || '<div class="muted-empty">No usage recorded yet.</div>'}
            </div>
          </div>
        </div>

        <div class="ws-card" style="margin-bottom:12px">
          <div class="ws-card-head"><strong>SQLite Cached Responses (${(cache.entries || []).length})</strong><span style="font-size:11px;color:var(--text-3)">Instant 0-cost hits on repeat Ask turns</span></div>
          <div style="overflow-x:auto">
            <table class="data-table">
              <thead><tr><th>Prompt Preview</th><th>Model</th><th>Hits</th><th>Saved Tok</th><th>Expires</th><th></th></tr></thead>
              <tbody>
                ${(cache.entries || []).map((e) => `<tr><td>${esc(e.prompt_preview || '(prompt)')}</td><td class="mono">${esc(e.model_id)}</td><td class="mono">${e.hits}</td><td class="mono" style="color:var(--green)">${formatTokens(e.saved_tokens)}</td><td class="mono" style="font-size:10.5px">${esc((e.expires_at || '').slice(0, 16))}</td><td><button class="btn btn-danger btn-sm" data-del-ck="${esc(e.cache_key)}">×</button></td></tr>`).join('') || '<tr><td colspan="6" class="muted-empty">No cached entries yet. Use Ask mode to populate the cache automatically.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>

        <div class="ws-card">
          <div class="ws-card-head"><strong>Usage By Model</strong></div>
          <table class="data-table">
            <thead><tr><th>Provider</th><th>Model</th><th>Req</th><th>Prompt</th><th>Out</th><th>Cached</th><th>Cost</th></tr></thead>
            <tbody>
              ${(d.byModel || []).map((m) => `<tr><td>${esc(m.provider_name)}</td><td class="mono">${esc(m.model_id)}</td><td class="mono">${m.requests}</td><td class="mono">${formatTokens(m.prompt_tokens)}</td><td class="mono">${formatTokens(m.completion_tokens)}</td><td class="mono" style="color:var(--cyan)">${formatTokens(m.cached_tokens)}</td><td class="mono">${formatUsd(m.cost_usd)}</td></tr>`).join('') || '<tr><td colspan="7" class="muted-empty">No usage yet.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;

    viewCache.querySelector('#tc-refresh').addEventListener('click', loadTokenCacheTab);
    viewCache.querySelector('#tc-clear-cache').addEventListener('click', async () => {
      if (!confirm('Clear all cached SQLite responses?')) return;
      const r = await api('/api/tokens/cache', { method: 'DELETE' });
      toast(`Cleared ${r.deleted} cached item(s)`, 'info');
      loadTokenCacheTab();
    });
    viewCache.querySelectorAll('[data-del-ck]').forEach((b) => b.addEventListener('click', async () => {
      await api(`/api/tokens/cache/${encodeURIComponent(b.dataset.delCk)}`, { method: 'DELETE' });
      loadTokenCacheTab();
    }));
    viewCache.querySelector('#tc-cfg-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      await api('/api/tokens/cache/config', {
        method: 'PUT',
        body: {
          enabled: fd.get('enabled') === 'on',
          dedupe_tool_reads: fd.get('dedupe_tool_reads') === 'on',
          prompt_cache_hints: fd.get('prompt_cache_hints') === 'on',
          auto_compact: fd.get('auto_compact') === 'on',
          lazy_skill_loading: fd.get('lazy_skill_loading') === 'on',
          ttl_hours: Number(fd.get('ttl_hours')) || 24,
          max_entries: Number(fd.get('max_entries')) || 500,
          memory_token_budget: Number(fd.get('memory_token_budget')) || 700,
          max_history_images: Number(fd.get('max_history_images')) || 4,
        },
      });
      toast('Optimizer & Cache settings saved!', 'success');
      loadTokenCacheTab();
    });
  }

  // ================= AUTO-PILOT TAB =================
  async function loadAutopilotTab() {
    if (!viewAutopilot) return;
    const [cfgRes, logsRes, convRes] = await Promise.all([api('/api/supervisor/config'), api('/api/supervisor/logs?limit=25'), api('/api/chat/conversations')]);
    const cfg = cfgRes.config || {}, fc = cfgRes.fileCheck || {}, logs = logsRes.logs || [];
    const convs = (convRes.conversations || []).slice(0, 10);
    viewAutopilot.innerHTML = `
      <div class="ws-pad">
        <div class="ws-head">
          <div>
            <h2>Auto-Pilot Supervisor (/setup)</h2>
            <p>Reads Worker AI's latest output + tool progress first, then sends a direct goal-driven response until output file(s) exist on disk.</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <span class="badge ${cfg.enabled ? 'amber' : ''}">${cfg.enabled ? 'ACTIVE' : 'OFF'}</span>
            <button id="ap-open-setup" class="btn btn-primary btn-sm">Open Full /setup Editor</button>
          </div>
        </div>
        <div class="grid-2" style="margin-bottom:12px">
          <div class="ws-card">
            <div class="ws-card-head"><strong>Active Configuration</strong></div>
            <div class="kv-row"><span>Supervisor Model</span><code class="mono">${esc(cfg.model_id || '(not set)')}</code></div>
            <div class="kv-row"><span>API Endpoint</span><code class="mono">${esc(cfg.base_url || '-')}</code></div>
            <div class="kv-row"><span>API Key</span><span class="badge ${cfg.has_api_key ? 'green' : 'amber'}">${cfg.has_api_key ? esc(cfg.api_key_masked) : 'Not configured'}</span></div>
            <div class="kv-row"><span>Required Output</span><code class="mono">${esc(cfg.expected_output_pattern || 'Auto-Detect (no extension needed)')}</code></div>
            <div class="kv-row"><span>Max Rounds</span><span class="mono">${cfg.max_rounds || 15}</span></div>
          </div>
          <div class="ws-card">
            <div class="ws-card-head"><strong>Resume Existing Task</strong><span class="badge ${fc.found ? 'green' : 'amber'}">${fc.checked ? (fc.found ? `Found ${fc.matched.length}` : 'Not found yet') : 'No pattern'}</span></div>
            <div style="font-size:11.8px;color:var(--text-2);margin-bottom:8px">Continue an interrupted conversation with Auto-Pilot ON without redoing already completed steps:</div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
              <select id="ap-resume-conv" class="ws-select" style="flex:1;max-width:none">
                ${convs.map((c) => `<option value="${esc(c.id)}">${esc(c.title)} (${esc(c.model_id || '')})</option>`).join('') || '<option value="">No conversations</option>'}
              </select>
              <button id="ap-resume-btn" class="btn btn-success btn-sm" ${!convs.length ? 'disabled' : ''}>▶ Resume</button>
            </div>
            ${(fc.matched || []).slice(0, 6).map((f) => `<span class="badge green" style="margin:2px">📄 ${esc(f.path)}</span>`).join('')}
          </div>
        </div>
        <div class="ws-card">
          <div class="ws-card-head"><strong>2-Way Trace: Worker Output → Supervisor Reply (${logs.length})</strong></div>
          ${logs.map((l) => `<div class="sup-log-item"><div class="sup-log-head"><span><strong>Round ${l.round}</strong> <span class="badge ${l.decision === 'DONE' ? 'green' : l.decision === 'ERROR' ? 'amber' : 'cyan'}">${esc(l.decision)}</span></span><span style="color:var(--text-3);font-size:10.5px">${esc((l.created_at || '').slice(0, 19))}</span></div><div>${esc(l.reason || '')}</div>${l.worker_output_preview ? `<div class="sup-log-reply" style="color:var(--cyan)">← Worker: ${esc(l.worker_output_preview.slice(0, 260))}</div>` : ''}${l.forwarded_reply ? `<div class="sup-log-reply" style="color:var(--amber)">→ Reply: ${esc(l.forwarded_reply)}</div>` : ''}</div>`).join('') || '<div class="muted-empty">No rounds logged yet.</div>'}
        </div>
      </div>`;
    viewAutopilot.querySelector('#ap-open-setup').addEventListener('click', () => onOpenModal?.('supervisor'));
    viewAutopilot.querySelector('#ap-resume-btn')?.addEventListener('click', async () => {
      const convId = viewAutopilot.querySelector('#ap-resume-conv')?.value;
      if (!convId) return;
      try {
        const r = await api('/api/supervisor/resume', { method: 'POST', body: { conversation_id: convId } });
        toast('▶ Auto-Pilot resumed!', 'success');
        switchTab('agent');
        await onOpenConversation?.(r.conversationId);
      } catch (e) { toast(e.message, 'error', 5000); }
    });
  }

  // ================= SKILLS & MEMORY TAB =================
  async function loadKnowledgeTab() {
    if (!viewKnowledge) return;
    const [memRes, skRes] = await Promise.all([api('/api/memory'), api('/api/skills')]);
    const mems = memRes.memories || [], skills = skRes.skills || [];
    viewKnowledge.innerHTML = `
      <div class="ws-pad">
        <div class="ws-head">
          <div>
            <h2>Skills &amp; Cross-Model Memory</h2>
            <p>Permanent SQLite memory shared across every AI model + lazy-loaded <code>SKILL.md</code> instructions.</p>
          </div>
          <div style="display:flex;gap:8px">
            <button id="kn-edit-skills" class="btn btn-ghost btn-sm">Manage Skills</button>
            <button id="kn-edit-mem" class="btn btn-primary btn-sm">Manage Memory</button>
          </div>
        </div>
        <div class="grid-2">
          <div class="ws-card">
            <div class="ws-card-head"><strong>Persistent Memories</strong><span class="badge purple">${mems.length}</span></div>
            ${mems.slice(0, 20).map((m) => `<div class="sup-log-item"><div class="sup-log-head"><strong>${m.pinned ? '📌 ' : ''}${esc(m.title)}</strong><span class="badge purple">${esc(m.category)}</span></div><div style="color:var(--text-2);font-size:11.5px">${esc(m.content)}</div></div>`).join('') || '<div class="muted-empty">No memories saved yet.</div>'}
          </div>
          <div class="ws-card">
            <div class="ws-card-head"><strong>Installed Skills (SKILL.md)</strong><span class="badge cyan">${skills.length}</span></div>
            ${skills.map((s) => `<div class="sup-log-item"><div class="sup-log-head"><strong>${esc(s.name)} <span class="badge cyan">/${esc(s.slug)}</span> ${(s.bundled_files || []).length ? `<span class="badge green">${s.bundled_files.length} files</span>` : ''}</strong><span class="badge ${s.enabled ? 'green' : ''}">${s.enabled ? 'ON' : 'OFF'}</span></div><div style="color:var(--text-2);font-size:11.5px">${esc(s.description || '')}</div></div>`).join('') || '<div class="muted-empty">No skills loaded yet.</div>'}
          </div>
        </div>
      </div>`;
    viewKnowledge.querySelector('#kn-edit-skills').addEventListener('click', () => onOpenModal?.('skills'));
    viewKnowledge.querySelector('#kn-edit-mem').addEventListener('click', () => onOpenModal?.('memory'));
  }

  return {
    switchTab,
    runPythonFile(fp) { switchTab('python'); setTimeout(() => loadPythonLab(fp), 10); },
    getActiveTab: () => activeTab,
  };
}
