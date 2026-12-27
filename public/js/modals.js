import { api, esc, formatBytes, formatTokens, formatUsd, openModal, closeModal, toast } from './api.js';

export function createModals(state, hooks) {
  const { onProvidersChanged, onSkillsChanged, onSettingsChanged, onTunnelChanged, onOpenFile, getFlatFiles, onSelectModel, onOpenConversation, onSupervisorChanged, getSelectedWorker } = hooks;

  async function showProvidersModal() {
    state.providers = (await api('/api/providers')).providers || [];
    onProvidersChanged();
    const listHtml = state.providers.map((p) => `
      <div class="card">
        <div class="card-title">
          <div><strong>${esc(p.name)}</strong> <span class="badge cyan">${esc(p.type)}</span> ${p.is_default ? '<span class="badge green">DEFAULT</span>' : ''} ${p.type !== 'ollama' && !p.has_api_key ? '<span class="badge amber">API key needed</span>' : '<span class="badge green">Ready</span>'}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button class="btn btn-ghost btn-sm" data-fetch="${esc(p.id)}">Fetch Models</button>
            <button class="btn btn-ghost btn-sm" data-test="${esc(p.id)}">Test</button>
            <button class="btn btn-ghost btn-sm" data-edit="${esc(p.id)}">Edit</button>
            <button class="btn btn-danger btn-sm" data-del="${esc(p.id)}">Delete</button>
          </div>
        </div>
        <div style="font-size:11.5px;color:var(--text-2);font-family:var(--font-mono);margin-bottom:8px">${esc(p.base_url)} • Key: ${p.has_api_key ? esc(p.api_key_masked) : '(none)'} • Default: ${esc(p.default_model || '-')}</div>
        <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center">
          ${(p.models || []).slice(0, 14).map((m) => `<span class="badge ${m.model_id === p.default_model ? 'purple' : ''}">${esc(m.model_id)} ${m.supports_vision ? '👁' : ''}${m.supports_reasoning ? '🧠' : ''}</span>`).join('')}
          ${(p.models || []).length > 14 ? `<span class="badge">+${p.models.length - 14} more</span>` : ''}
          <button class="btn btn-ghost btn-sm" data-add-m="${esc(p.id)}" style="margin-left:auto">+ Custom Model</button>
        </div>
      </div>`).join('');
    const body = openModal('Custom AI Providers & Models', `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <p style="color:var(--text-2);font-size:12px">All API keys are AES-256-GCM encrypted in SQLite.</p>
        <button id="btn-add-p" class="btn btn-primary btn-sm">+ Add Provider</button>
      </div>
      <div id="prov-form-wrap" class="hidden"></div>${listHtml}`, { wide: true });

    body.querySelector('#btn-add-p').addEventListener('click', () => renderProvForm(body, null));
    body.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => renderProvForm(body, state.providers.find((x) => x.id === b.dataset.edit))));
    body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { if (!confirm('Delete provider?')) return; await api(`/api/providers/${b.dataset.del}`, { method: 'DELETE' }); showProvidersModal(); }));
    body.querySelectorAll('[data-fetch]').forEach((b) => b.addEventListener('click', async () => { b.textContent = 'Fetching…'; try { const r = await api(`/api/providers/${b.dataset.fetch}/fetch-models`, { method: 'POST' }); toast(`Synced ${r.count} models!`, 'success'); showProvidersModal(); } catch (e) { toast(e.message, 'error'); b.textContent = 'Fetch Models'; } }));
    body.querySelectorAll('[data-test]').forEach((b) => b.addEventListener('click', async () => { b.textContent = 'Testing…'; try { const r = await api(`/api/providers/${b.dataset.test}/test`, { method: 'POST' }); toast(`OK: "${r.reply}" (${r.latencyMs}ms)`, 'success', 4000); } catch (e) { toast(e.message, 'error', 5000); } finally { b.textContent = 'Test'; } }));
    body.querySelectorAll('[data-add-m]').forEach((b) => b.addEventListener('click', () => renderModelForm(body, b.dataset.addM)));
  }

  function renderProvForm(body, ex) {
    const w = body.querySelector('#prov-form-wrap'); w.classList.remove('hidden');
    w.innerHTML = `<form id="pf" class="card" style="border-color:var(--border-accent)">
      <div class="grid-2">
        <div class="field"><label>Name</label><input type="text" name="name" value="${esc(ex?.name || '')}" required /></div>
        <div class="field"><label>Format</label><select name="type">${['openai','anthropic','gemini','ollama','custom'].map((t) => `<option value="${t}" ${(ex?.type || 'openai') === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
        <div class="field"><label>Base URL</label><input type="text" name="base_url" value="${esc(ex?.base_url || 'https://api.openai.com/v1')}" required /></div>
        <div class="field"><label>API Key ${ex?.has_api_key ? '(blank keeps current)' : ''}</label><input type="password" name="api_key" placeholder="sk-..." /></div>
        <div class="field"><label>Default Model</label><input type="text" name="default_model" value="${esc(ex?.default_model || '')}" /></div>
        <div class="field"><label>Custom Headers (JSON)</label><input type="text" name="custom_headers" value="${esc(JSON.stringify(ex?.custom_headers || {}))}" /></div>
      </div>
      <div class="check-row">
        <label class="check-label"><input type="checkbox" name="supports_vision" ${ex?.supports_vision !== false ? 'checked' : ''} /> Vision (Image)</label>
        <label class="check-label"><input type="checkbox" name="supports_reasoning" ${ex?.supports_reasoning !== false ? 'checked' : ''} /> Reasoning</label>
        <label class="check-label"><input type="checkbox" name="supports_tools" ${ex?.supports_tools !== false ? 'checked' : ''} /> Tools</label>
        <label class="check-label"><input type="checkbox" name="is_default" ${ex?.is_default ? 'checked' : ''} /> Default</label>
      </div>
      <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary btn-sm">Save</button><button type="button" id="cp" class="btn btn-ghost btn-sm">Cancel</button></div>
    </form>`;
    w.querySelector('#cp').addEventListener('click', () => w.classList.add('hidden'));
    w.querySelector('#pf').addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(e.target);
      let hdr = {}; try { hdr = JSON.parse(fd.get('custom_headers') || '{}'); } catch (_) { return toast('Invalid headers JSON', 'error'); }
      const payload = { name: fd.get('name'), type: fd.get('type'), base_url: fd.get('base_url'), api_key: fd.get('api_key') || undefined, default_model: fd.get('default_model'), custom_headers: hdr, supports_vision: fd.get('supports_vision') === 'on', supports_reasoning: fd.get('supports_reasoning') === 'on', supports_tools: fd.get('supports_tools') === 'on', is_default: fd.get('is_default') === 'on' };
      if (ex) await api(`/api/providers/${ex.id}`, { method: 'PUT', body: payload }); else await api('/api/providers', { method: 'POST', body: payload });
      toast('Provider saved!', 'success'); showProvidersModal();
    });
  }

  function renderModelForm(body, pid) {
    const w = body.querySelector('#prov-form-wrap'); w.classList.remove('hidden');
    w.innerHTML = `<form id="mf" class="card" style="border-color:var(--border-accent)">
      <div class="grid-3">
        <div class="field"><label>Model ID</label><input type="text" name="model_id" required /></div>
        <div class="field"><label>Display Name</label><input type="text" name="display_name" /></div>
        <div class="field"><label>Context Window</label><input type="number" name="context_window" value="128000" /></div>
      </div>
      <div class="check-row">
        <label class="check-label"><input type="checkbox" name="supports_vision" checked /> Vision</label>
        <label class="check-label"><input type="checkbox" name="supports_reasoning" checked /> Reasoning</label>
        <label class="check-label"><input type="checkbox" name="supports_tools" checked /> Tools</label>
      </div>
      <div style="display:flex;gap:8px"><button type="submit" class="btn btn-primary btn-sm">Add Model</button><button type="button" id="cm" class="btn btn-ghost btn-sm">Cancel</button></div>
    </form>`;
    w.querySelector('#cm').addEventListener('click', () => w.classList.add('hidden'));
    w.querySelector('#mf').addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(e.target);
      await api(`/api/providers/${pid}/models`, { method: 'POST', body: { model_id: fd.get('model_id'), display_name: fd.get('display_name') || fd.get('model_id'), context_window: Number(fd.get('context_window')) || 128000, supports_vision: fd.get('supports_vision') === 'on', supports_reasoning: fd.get('supports_reasoning') === 'on', supports_tools: fd.get('supports_tools') === 'on' } });
      toast('Model added!', 'success'); showProvidersModal();
    });
  }

  async function showMemoryModal() {
    const memories = (await api('/api/memory')).memories || [];
    const body = openModal('Cross-Model Persistent Memory', `
      <p style="color:var(--text-2);font-size:12px;margin-bottom:12px">Shared permanently across ALL AI providers and models.</p>
      <div style="display:flex;gap:8px;margin-bottom:12px">
        <input id="mem-q" type="text" placeholder="Search memories..." style="flex:1;padding:7px 10px;border-radius:6px;border:1px solid var(--border-strong);background:var(--bg-0);color:var(--text-0)" />
        <button id="btn-am" class="btn btn-primary btn-sm">+ Add Memory</button>
        <button id="btn-pm" class="btn btn-ghost btn-sm">Preview Injection</button>
      </div>
      <div id="mf-wrap" class="hidden"></div><div id="mp-wrap" class="hidden"></div><div id="ml"></div>`, { wide: true });
    const ml = body.querySelector('#ml');
    function render(items) {
      ml.innerHTML = items.map((m) => `<div class="card"><div class="card-title"><div>${m.pinned ? '📌 ' : ''}<strong>${esc(m.title)}</strong> <span class="badge purple">${esc(m.scope)}</span> <span class="badge cyan">${esc(m.category)}</span> <span class="badge">${m.token_estimate || 0} tok • ${m.hit_count || 0} hits</span></div><div style="display:flex;gap:5px"><button class="btn btn-ghost btn-sm" data-pin="${esc(m.id)}">${m.pinned ? 'Unpin' : 'Pin'}</button><button class="btn btn-danger btn-sm" data-del="${esc(m.id)}">Delete</button></div></div><div style="font-size:12.5px;color:var(--text-1)">${esc(m.content)}</div></div>`).join('') || `<div class="muted-empty">No memories yet.</div>`;
      ml.querySelectorAll('[data-pin]').forEach((b) => b.addEventListener('click', async () => { const c = memories.find((x) => x.id === b.dataset.pin); await api(`/api/memory/${c.id}`, { method: 'PUT', body: { pinned: !c.pinned } }); showMemoryModal(); }));
      ml.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/memory/${b.dataset.del}`, { method: 'DELETE' }); showMemoryModal(); }));
    }
    render(memories);
    body.querySelector('#mem-q').addEventListener('input', (e) => { const q = e.target.value.toLowerCase(); render(memories.filter((m) => `${m.title} ${m.content}`.toLowerCase().includes(q))); });
    body.querySelector('#btn-pm').addEventListener('click', async () => { const pv = await api('/api/memory/preview', { method: 'POST', body: { query: body.querySelector('#mem-q').value, projectId: state.projectId } }); const w = body.querySelector('#mp-wrap'); w.classList.remove('hidden'); w.innerHTML = `<div class="card" style="border-color:var(--green)"><div class="card-title">Injection Preview <span class="badge green">${pv.tokensUsed} used • ${pv.tokensSaved} saved</span></div><pre style="white-space:pre-wrap;font-size:11.5px">${esc(pv.text || '(none)')}</pre></div>`; });
    body.querySelector('#btn-am').addEventListener('click', () => {
      const w = body.querySelector('#mf-wrap'); w.classList.remove('hidden');
      w.innerHTML = `<form id="mform" class="card" style="border-color:var(--border-accent)"><div class="grid-3"><div class="field"><label>Title</label><input type="text" name="title" required /></div><div class="field"><label>Scope</label><select name="scope"><option value="global">Global</option><option value="project">Project</option></select></div><div class="field"><label>Category</label><select name="category"><option value="preference">preference</option><option value="fact">fact</option><option value="architecture">architecture</option><option value="rule">rule</option><option value="bugfix">bugfix</option></select></div></div><div class="field"><label>Content</label><textarea name="content" rows="3" required></textarea></div><label class="check-label"><input type="checkbox" name="pinned" /> Pin</label><div style="margin-top:8px"><button type="submit" class="btn btn-primary btn-sm">Save Memory</button></div></form>`;
      w.querySelector('#mform').addEventListener('submit', async (e) => { e.preventDefault(); const fd = new FormData(e.target); await api('/api/memory', { method: 'POST', body: { title: fd.get('title'), content: fd.get('content'), scope: fd.get('scope'), projectId: state.projectId, category: fd.get('category'), pinned: fd.get('pinned') === 'on' } }); toast('Memory saved!', 'success'); showMemoryModal(); });
    });
  }

  async function showSkillsModal() {
    state.skills = (await api('/api/skills')).skills || [];
    onSkillsChanged();
    const body = openModal('Skills Loader (SKILL.md)', `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:12px;flex-wrap:wrap">
        <p style="color:var(--text-2);font-size:12px">Synced with <code>${esc(state.serverInfo?.skillsDir || 'skills/')}</code>. Lazy loaded to save tokens.</p>
        <div style="display:flex;gap:6px"><button id="bsync" class="btn btn-ghost btn-sm">Sync Disk</button><button id="bimp" class="btn btn-ghost btn-sm">Import .md/.zip</button><button id="bnew" class="btn btn-primary btn-sm">+ Create Skill</button><input id="skf" type="file" accept=".md,.zip" hidden /></div>
      </div>
      <div id="sf-wrap" class="hidden"></div>
      ${state.skills.map((s) => `<div class="card"><div class="card-title"><div><strong>${esc(s.name)}</strong> <span class="badge cyan">/${esc(s.slug)}</span> <span class="badge">${s.token_estimate} tok</span> ${(s.bundled_files || []).length ? `<span class="badge green">${s.bundled_files.length} files</span>` : ''}</div><div style="display:flex;gap:6px"><button class="btn btn-ghost btn-sm" data-edit="${esc(s.id)}">Edit</button><button class="btn btn-ghost btn-sm" data-tog="${esc(s.id)}">${s.enabled ? 'Disable' : 'Enable'}</button><button class="btn btn-danger btn-sm" data-del="${esc(s.id)}">Delete</button></div></div><div style="font-size:12px;color:var(--text-1)">${esc(s.description)}</div><div style="font-size:11px;color:var(--text-3);margin-top:4px">${(s.triggers || []).length ? `Triggers: ${esc(s.triggers.join(', '))}` : 'Auto-triggers from description'} • <code>${esc(s.skill_dir || '')}</code></div></div>`).join('')}`, { wide: true });

    const fi = body.querySelector('#skf');
    body.querySelector('#bimp').addEventListener('click', () => fi.click());
    fi.addEventListener('change', async (e) => { if (!e.target.files.length) return; const fd = new FormData(); fd.append('file', e.target.files[0]); const r = await api('/api/skills/import', { method: 'POST', body: fd }); toast(`Imported ${r.imported.length} skill(s)!`, 'success'); showSkillsModal(); });
    body.querySelector('#bsync').addEventListener('click', async () => { const r = await api('/api/skills/sync', { method: 'POST' }); toast(`Synced ${r.synced} skill(s)`, 'success'); showSkillsModal(); });
    body.querySelector('#bnew').addEventListener('click', () => renderSkillForm(body, null));
    body.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => renderSkillForm(body, state.skills.find((x) => x.id === b.dataset.edit))));
    body.querySelectorAll('[data-tog]').forEach((b) => b.addEventListener('click', async () => { const c = state.skills.find((x) => x.id === b.dataset.tog); await api(`/api/skills/${c.id}`, { method: 'PUT', body: { enabled: !c.enabled } }); showSkillsModal(); }));
    body.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/skills/${b.dataset.del}`, { method: 'DELETE' }); showSkillsModal(); }));
  }

  function renderSkillForm(body, ex) {
    const w = body.querySelector('#sf-wrap'); w.classList.remove('hidden');
    w.innerHTML = `<form id="sf" class="card" style="border-color:var(--border-accent)"><div class="grid-2"><div class="field"><label>Name</label><input type="text" name="name" value="${esc(ex?.name || '')}" required /></div><div class="field"><label>Triggers (comma-separated)</label><input type="text" name="triggers" value="${esc((ex?.triggers || []).join(', '))}" /></div></div><div class="field"><label>Description</label><input type="text" name="description" value="${esc(ex?.description || '')}" /></div><div class="field"><label>Instructions</label><textarea name="instructions" rows="6" required>${esc(ex?.instructions || '')}</textarea></div><button type="submit" class="btn btn-primary btn-sm">Save SKILL.md</button></form>`;
    w.querySelector('#sf').addEventListener('submit', async (e) => { e.preventDefault(); const fd = new FormData(e.target); const p = { name: fd.get('name'), description: fd.get('description'), triggers: fd.get('triggers'), instructions: fd.get('instructions'), enabled: true, auto_load: true }; if (ex) await api(`/api/skills/${ex.id}`, { method: 'PUT', body: p }); else await api('/api/skills', { method: 'POST', body: p }); toast('Skill saved!', 'success'); showSkillsModal(); });
  }

  async function showTokensModal() {
    const d = await api('/api/tokens/analytics?days=30');
    const s = d.summary || {}, cfg = d.optimizationConfig || {};
    const maxDay = Math.max(1, ...(d.byDay || []).map((x) => x.total_tokens || 0));
    const body = openModal('Token Usage & Optimization Dashboard', `
      <div class="grid-4" style="margin-bottom:14px">
        <div class="kpi-card"><div class="kpi-label">Total Tokens (30d)</div><div class="kpi-val">${formatTokens(s.total_tokens)}</div><div class="kpi-sub">${s.requests || 0} requests</div></div>
        <div class="kpi-card"><div class="kpi-label">Est. Cost</div><div class="kpi-val">${formatUsd(s.total_cost_usd)}</div><div class="kpi-sub">In ${formatTokens(s.prompt_tokens)} • Out ${formatTokens(s.completion_tokens)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Tokens Saved</div><div class="kpi-val" style="color:var(--green)">${formatTokens(s.saved_tokens_estimate)}</div><div class="kpi-sub">${s.savings_pct || 0}% saved</div></div>
        <div class="kpi-card"><div class="kpi-label">Avg Latency</div><div class="kpi-val">${((s.avg_latency_ms || 0) / 1000).toFixed(1)}s</div><div class="kpi-sub">Think ${formatTokens(s.reasoning_tokens)}</div></div>
      </div>
      <div class="grid-2">
        <div class="card"><div class="card-title">Daily Usage</div><div class="bar-chart">${(d.byDay || []).map((x) => `<div class="bar-col"><div class="bar-fill" style="height:${Math.max(5, Math.round((x.total_tokens / maxDay) * 85))}px"></div><div class="bar-label">${x.day.slice(5)}</div></div>`).join('') || '<div class="muted-empty">No usage yet.</div>'}</div></div>
        <div class="card"><div class="card-title">Optimizer Settings</div><form id="of">
          <div class="check-row" style="margin-top:0">
            <label class="check-label"><input type="checkbox" name="auto_compact" ${cfg.auto_compact ? 'checked' : ''} /> Auto-compact</label>
            <label class="check-label"><input type="checkbox" name="lazy_skill_loading" ${cfg.lazy_skill_loading ? 'checked' : ''} /> Lazy skills</label>
            <label class="check-label"><input type="checkbox" name="prompt_cache_hints" ${cfg.prompt_cache_hints ? 'checked' : ''} /> Cache hints</label>
          </div>
          <div class="grid-2">
            <div class="field"><label>Memory budget (tok)</label><input type="number" name="memory_token_budget" value="${cfg.memory_token_budget || 700}" /></div>
            <div class="field"><label>Max history images</label><input type="number" name="max_history_images" value="${cfg.max_history_images ?? 4}" /></div>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">Save Optimizer</button>
        </form></div>
      </div>
      <div class="card"><div class="card-title">By Model</div><table class="data-table"><thead><tr><th>Provider</th><th>Model</th><th>Req</th><th>Prompt</th><th>Out</th><th>Cost</th></tr></thead><tbody>${(d.byModel || []).map((m) => `<tr><td>${esc(m.provider_name)}</td><td class="mono">${esc(m.model_id)}</td><td class="mono">${m.requests}</td><td class="mono">${formatTokens(m.prompt_tokens)}</td><td class="mono">${formatTokens(m.completion_tokens)}</td><td class="mono">${formatUsd(m.cost_usd)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted-empty">No usage yet.</td></tr>'}</tbody></table></div>`, { wide: true });
    body.querySelector('#of').addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(e.target);
      await api('/api/settings', { method: 'PUT', body: { 'optimizer.auto_compact': fd.get('auto_compact') === 'on' ? 'true' : 'false', 'optimizer.lazy_skill_loading': fd.get('lazy_skill_loading') === 'on' ? 'true' : 'false', 'optimizer.prompt_cache_hints': fd.get('prompt_cache_hints') === 'on' ? 'true' : 'false', 'optimizer.memory_token_budget': fd.get('memory_token_budget'), 'optimizer.max_history_images': fd.get('max_history_images') } });
      toast('Optimizer saved!', 'success');
    });
  }

  async function showShareModal() {
    const st = await api('/api/tunnel'); onTunnelChanged(st);
    const body = openModal('Public Access & Security', `
      <div class="card"><div class="card-title"><span>URLs</span><span class="badge ${st.status === 'running' ? 'green' : ''}">${esc(st.status.toUpperCase())}</span></div>
        <div class="field"><label>Current Public URL</label><div style="display:flex;gap:6px"><input type="text" readonly value="${esc(location.origin)}" /><button class="btn btn-ghost btn-sm" data-c="${esc(location.origin)}">Copy</button></div></div>
        ${st.publicUrl ? `<div class="field"><label style="color:var(--green)">Tunnel HTTPS Link</label><div style="display:flex;gap:6px"><input type="text" readonly value="${esc(st.publicUrl)}" /><button class="btn btn-success btn-sm" data-c="${esc(st.publicUrl)}">Copy</button></div></div>` : ''}
        <div style="display:flex;gap:8px;margin-top:8px">${st.status === 'running' ? '<button id="bt-stop" class="btn btn-danger btn-sm">Stop Tunnel</button>' : '<button id="bt-start" class="btn btn-primary btn-sm">Start Localtunnel HTTPS</button>'}</div>
      </div>
      <div class="card"><div class="card-title">Password Lock <span class="badge ${st.requireAuth ? 'green' : 'amber'}">${st.requireAuth ? 'PROTECTED' : 'OPEN'}</span></div>
        <form id="pwf" style="display:flex;gap:8px;align-items:flex-end"><div class="field" style="flex:1;margin:0"><label>New Password (empty = disable lock)</label><input id="npw" type="password" /></div><button type="submit" class="btn btn-primary btn-sm">Save Password</button></form>
      </div>`);
    body.querySelectorAll('[data-c]').forEach((b) => b.addEventListener('click', () => { navigator.clipboard.writeText(b.dataset.c); toast('Copied!', 'success', 1200); }));
    body.querySelector('#bt-start')?.addEventListener('click', async () => { onTunnelChanged(await api('/api/tunnel/start', { method: 'POST', body: { provider: 'localtunnel' } })); showShareModal(); });
    body.querySelector('#bt-stop')?.addEventListener('click', async () => { onTunnelChanged(await api('/api/tunnel/stop', { method: 'POST' })); showShareModal(); });
    body.querySelector('#pwf').addEventListener('submit', async (e) => { e.preventDefault(); await api('/api/settings', { method: 'PUT', body: { 'security.new_password': body.querySelector('#npw').value } }); toast('Security updated!', 'success'); showShareModal(); });
  }

  async function showSettingsModal() {
    const [sd, bd] = await Promise.all([api('/api/settings'), api('/api/backups')]);
    const st = sd.settings || {};
    const body = openModal('Settings & SQLite Database Backups', `
      <form id="stf" class="card">
        <div class="grid-3">
          <div class="field"><label>Font Size (px)</label><input type="number" name="editor.font_size" value="${esc(st['editor.font_size'] || '14')}" /></div>
          <div class="field"><label>Tab Size</label><input type="number" name="editor.tab_size" value="${esc(st['editor.tab_size'] || '2')}" /></div>
          <div class="field"><label>Max Agent Steps</label><input type="number" name="agent.max_steps" value="${esc(st['agent.max_steps'] || '25')}" /></div>
        </div>
        <div class="check-row">
          <label class="check-label"><input type="checkbox" name="editor.word_wrap" ${st['editor.word_wrap'] === 'true' ? 'checked' : ''} /> Word Wrap</label>
          <label class="check-label"><input type="checkbox" name="agent.allow_terminal_tools" ${st['agent.allow_terminal_tools'] !== 'false' ? 'checked' : ''} /> Allow Agent Terminal Tool</label>
        </div>
        <div class="field"><label>Global System Prompt</label><textarea name="agent.default_system_prompt" rows="3">${esc(st['agent.default_system_prompt'] || '')}</textarea></div>
        <button type="submit" class="btn btn-primary btn-sm">Save Settings</button>
      </form>
      <div class="card"><div class="card-title"><span>SQLite DB: <code>${esc(state.serverInfo?.dbPath || 'data/aether.db')}</code></span><button id="bcb" class="btn btn-success btn-sm">Create Backup</button></div>
        ${(bd.backups || []).map((b) => `<div style="display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid var(--border);font-size:12px"><span class="mono">${esc(b.name)}</span><span>${formatBytes(b.size)} <a class="btn btn-ghost btn-sm" href="/api/backups/${encodeURIComponent(b.name)}">Download</a></span></div>`).join('') || '<div class="muted-empty">No backups yet.</div>'}
      </div>`);
    body.querySelector('#stf').addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(e.target);
      const r = await api('/api/settings', { method: 'PUT', body: { 'editor.font_size': fd.get('editor.font_size'), 'editor.tab_size': fd.get('editor.tab_size'), 'editor.word_wrap': fd.get('editor.word_wrap') === 'on' ? 'true' : 'false', 'agent.max_steps': fd.get('agent.max_steps'), 'agent.allow_terminal_tools': fd.get('agent.allow_terminal_tools') === 'on' ? 'true' : 'false', 'agent.default_system_prompt': fd.get('agent.default_system_prompt') } });
      onSettingsChanged(r.settings); toast('Settings saved!', 'success');
    });
    body.querySelector('#bcb').addEventListener('click', async () => { const r = await api('/api/backup', { method: 'POST' }); toast(`Backup: ${r.file}`, 'success'); showSettingsModal(); });
  }

  async function showSupervisorModal() {
    const [cfgRes, logsRes] = await Promise.all([api('/api/supervisor/config'), api('/api/supervisor/logs?limit=30')]);
    const cfg = cfgRes.config || {};
    const fc = cfgRes.fileCheck || { checked: false, matched: [], found: false };
    const logs = logsRes.logs || [];
    onSupervisorChanged?.(cfg);

    const fileBadgeHtml = (check) => {
      if (!check?.checked) return `<span class="badge">No file pattern set</span>`;
      if (check.found) return `<span class="badge green">✓ Found ${check.matched.length}: ${check.matched.slice(0, 3).map((f) => esc(f.name)).join(', ')}</span>`;
      return `<span class="badge amber">Not found yet on disk</span>`;
    };

    const logsHtml = (items) => items.map((l) => `
      <div class="sup-log-item">
        <div class="sup-log-head">
          <span><strong>Round ${l.round}</strong> <span class="badge ${l.decision === 'DONE' ? 'green' : l.decision === 'ERROR' || l.decision === 'MAX_ROUNDS' ? 'amber' : 'cyan'}">${esc(l.decision)}</span> <span style="color:var(--text-3);font-size:10.5px">${esc(l.model_id || '')}</span></span>
          <span style="color:var(--text-3);font-size:10.5px">${l.latency_ms ? `${(l.latency_ms / 1000).toFixed(1)}s • ` : ''}${esc((l.created_at || '').replace('T', ' ').slice(0, 19))}</span>
        </div>
        <div style="color:var(--text-1)">${esc(l.reason || '')}</div>
        ${l.worker_output_preview ? `<div class="sup-log-reply" style="color:var(--cyan)">← Worker Output: ${esc(l.worker_output_preview.slice(0, 300))}</div>` : ''}
        ${l.forwarded_reply ? `<div class="sup-log-reply" style="color:var(--amber)">→ Supervisor Reply: ${esc(l.forwarded_reply)}</div>` : ''}
      </div>`).join('') || `<div class="muted-empty">No supervisor rounds logged yet.</div>`;

    const body = openModal('Auto-Pilot Supervisor AI (/setup)', `
      <div class="sup-status-banner ${cfg.enabled ? 'active' : ''}" id="sup-banner">
        <div>
          <strong style="font-size:13.5px">🤖 2-AI Autonomous Supervisor</strong>
          <div style="font-size:11.5px;color:var(--text-2);margin-top:2px">Answers Worker AI questions, verifies output files on disk, and keeps the task running 24×7 until genuinely done.</div>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <span id="sup-state-badge" class="badge ${cfg.enabled ? 'amber' : ''}">${cfg.enabled ? 'ACTIVE' : 'OFF'}</span>
          <label class="check-label" style="margin:0"><input type="checkbox" id="sup-enabled-chk" ${cfg.enabled ? 'checked' : ''} /> Enable Auto-Pilot</label>
        </div>
      </div>

      <form id="sup-form">
        <div class="card">
          <div class="card-title"><span>1. Supervisor AI API (Second AI)</span><span style="font-size:11px;color:var(--text-3);font-weight:400">API key AES-256-GCM encrypted in SQLite</span></div>
          <div class="grid-3">
            <div class="field"><label>API Format</label><select name="provider_type">${['openai','anthropic','gemini','ollama','custom'].map((t) => `<option value="${t}" ${(cfg.provider_type || 'openai') === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
            <div class="field"><label>Base URL</label><input type="text" name="base_url" value="${esc(cfg.base_url || 'https://api.openai.com/v1')}" placeholder="https://api.openai.com/v1" required /></div>
            <div class="field"><label>API Key ${cfg.has_api_key ? '(leave blank to keep)' : ''}</label><input type="password" name="api_key" placeholder="${cfg.has_api_key ? esc(cfg.api_key_masked) : 'sk-...'}" /></div>
          </div>
          <div class="grid-2" style="align-items:end">
            <div class="field" style="margin-bottom:0">
              <label>Model ID</label>
              <input type="text" name="model_id" id="sup-model-input" list="sup-models-dl" value="${esc(cfg.model_id || '')}" placeholder="e.g. gpt-4o-mini, gemini-2.5-flash, claude-3-5-sonnet" />
              <datalist id="sup-models-dl"></datalist>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" id="sup-fetch-models" class="btn btn-ghost btn-sm">Fetch Models</button>
              <button type="button" id="sup-test-btn" class="btn btn-ghost btn-sm">Test Connection</button>
            </div>
          </div>
          <div id="sup-test-out" class="hidden"></div>
          <div class="field" style="margin-top:10px;margin-bottom:0"><label>Custom Supervisor Instructions (optional)</label><textarea name="system_prompt" rows="2" placeholder="Optional rules for how Supervisor should answer questions or approve work...">${esc(cfg.system_prompt || '')}</textarea></div>
        </div>

        <div class="card">
          <div class="card-title"><span>2. Task Goal &amp; Output File Tracker</span><span id="sup-file-status">${fileBadgeHtml(fc)}</span></div>
          <div class="field"><label>Task Goal to Track</label><textarea name="task_goal" rows="3" placeholder="Example: Create the complete Physics PYQ PowerPoint presentation from all uploaded page images and save it as a .pptx output file in the workspace.">${esc(cfg.task_goal || '')}</textarea></div>
          <div class="grid-3" style="align-items:end">
            <div class="field" style="margin-bottom:0"><label>Output File / Pattern (optional — blank = Auto-Detect)</label><input type="text" name="expected_output_pattern" id="sup-pattern-input" value="${esc(cfg.expected_output_pattern || '')}" placeholder="Blank = auto (no extension needed)" /></div>
            <div class="field" style="margin-bottom:0"><label>Max Autonomous Rounds (1–50)</label><input type="number" name="max_rounds" min="1" max="50" value="${Number(cfg.max_rounds) || 15}" /></div>
            <div><button type="button" id="sup-check-files" class="btn btn-ghost btn-sm" style="width:100%">Analyze &amp; Check</button></div>
          </div>
          <div id="sup-auto-analysis" style="margin-top:8px;font-size:11.5px;color:var(--cyan)"></div>
          <div id="sup-files-detail" style="margin-top:6px;font-size:11.5px;color:var(--text-2)"></div>
          <div class="check-row" style="margin-bottom:0">
            <label class="check-label"><input type="checkbox" name="require_output_file" ${cfg.require_output_file !== false ? 'checked' : ''} /> Require output file exists on disk before accepting DONE</label>
            <label class="check-label"><input type="checkbox" name="auto_answer_questions" ${cfg.auto_answer_questions !== false ? 'checked' : ''} /> Auto-answer Worker AI questions</label>
          </div>
        </div>

        <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
          <button type="submit" class="btn btn-ghost">Save Config</button>
          <button type="button" id="sup-start-task" class="btn btn-primary">🚀 Activate &amp; Start Tracking Task</button>
          <span style="margin-left:auto;font-size:11px;color:var(--text-3);align-self:center">Direct URL: <code>${esc(location.origin)}/setup</code></span>
        </div>
      </form>

      <div class="card" style="margin-bottom:0">
        <div class="card-title"><span>3. Supervisor Round History (${logs.length})</span><button type="button" id="sup-clear-logs" class="btn btn-danger btn-sm">Clear Logs</button></div>
        <div id="sup-logs-list" style="max-height:220px;overflow-y:auto">${logsHtml(logs)}</div>
      </div>`, { wide: true });

    const form = body.querySelector('#sup-form');
    const enChk = body.querySelector('#sup-enabled-chk');
    const banner = body.querySelector('#sup-banner');
    const badge = body.querySelector('#sup-state-badge');
    const testOut = body.querySelector('#sup-test-out');
    const fileStatus = body.querySelector('#sup-file-status');
    const filesDetail = body.querySelector('#sup-files-detail');

    const collectPayload = () => {
      const fd = new FormData(form);
      return {
        enabled: enChk.checked,
        provider_type: fd.get('provider_type'),
        base_url: fd.get('base_url'),
        api_key: fd.get('api_key') || undefined,
        model_id: fd.get('model_id'),
        system_prompt: fd.get('system_prompt') || '',
        task_goal: fd.get('task_goal') || '',
        expected_output_pattern: fd.get('expected_output_pattern') || '',
        max_rounds: Number(fd.get('max_rounds')) || 15,
        require_output_file: fd.get('require_output_file') === 'on',
        auto_answer_questions: fd.get('auto_answer_questions') === 'on',
      };
    };

    const syncBanner = (on) => {
      banner.classList.toggle('active', on);
      badge.className = `badge ${on ? 'amber' : ''}`;
      badge.textContent = on ? 'ACTIVE' : 'OFF';
    };
    enChk.addEventListener('change', () => syncBanner(enChk.checked));

    body.querySelector('#sup-fetch-models').addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.textContent = 'Fetching…';
      try {
        const r = await api('/api/supervisor/fetch-models', { method: 'POST', body: collectPayload() });
        const list = r.models || [];
        body.querySelector('#sup-models-dl').innerHTML = list.map((m) => `<option value="${esc(m)}"></option>`).join('');
        toast(`Fetched ${list.length} model(s)! Pick from the Model ID dropdown.`, 'success');
        if (list.length && !body.querySelector('#sup-model-input').value) body.querySelector('#sup-model-input').value = list[0];
      } catch (err) { toast(err.message, 'error', 5000); }
      finally { btn.textContent = 'Fetch Models'; }
    });

    body.querySelector('#sup-test-btn').addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.textContent = 'Testing…'; testOut.className = 'hidden';
      try {
        const r = await api('/api/supervisor/test', { method: 'POST', body: collectPayload() });
        testOut.className = 'sup-test-result ok';
        testOut.textContent = `✓ Connected (${r.latencyMs}ms): ${r.reply}`;
        toast('Supervisor AI connection OK!', 'success');
      } catch (err) {
        testOut.className = 'sup-test-result err';
        testOut.textContent = `✕ Failed: ${err.message}`;
        toast(err.message, 'error', 5000);
      } finally { btn.textContent = 'Test Connection'; }
    });

    const autoAnalysisEl = body.querySelector('#sup-auto-analysis');
    const goalEl = form.querySelector('[name="task_goal"]');
    let analyzeTimer = null;
    async function runAutoAnalyze() {
      try {
        const res = await api('/api/supervisor/analyze', { method: 'POST', body: { task_goal: goalEl.value } });
        if (autoAnalysisEl && res.analysis) {
          autoAnalysisEl.textContent = `✨ ${res.analysis.summary}`;
        }
      } catch (_) {}
    }
    goalEl?.addEventListener('input', () => { clearTimeout(analyzeTimer); analyzeTimer = setTimeout(runAutoAnalyze, 350); });
    runAutoAnalyze();

    body.querySelector('#sup-check-files').addEventListener('click', async () => {
      const pat = body.querySelector('#sup-pattern-input').value.trim();
      await runAutoAnalyze();
      let effectivePat = pat;
      if (!effectivePat) {
        const an = await api('/api/supervisor/analyze', { method: 'POST', body: { task_goal: goalEl.value } });
        effectivePat = an.analysis?.autoPattern || '';
      }
      const r = await api(`/api/supervisor/check-files?pattern=${encodeURIComponent(effectivePat)}`);
      fileStatus.innerHTML = fileBadgeHtml(r);
      filesDetail.innerHTML = r.matched?.length
        ? r.matched.slice(0, 12).map((f) => `<span class="badge green" style="margin:2px">📄 ${esc(f.path)} (${formatBytes(f.size)})</span>`).join('')
        : (r.checked ? `No non-empty files match <code>${esc(effectivePat)}</code> in workspace yet.` : 'Auto mode: verifies deliverables dynamically from AI output.');
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/supervisor/config', { method: 'PUT', body: collectPayload() });
        onSupervisorChanged?.(r.config);
        syncBanner(r.config.enabled);
        fileStatus.innerHTML = fileBadgeHtml(r.fileCheck);
        toast('Supervisor config saved!', 'success');
      } catch (err) { toast(err.message, 'error'); }
    });

    body.querySelector('#sup-start-task').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const worker = getSelectedWorker?.() || {};
      const payload = {
        ...collectPayload(),
        enabled: true,
        project_id: state.projectId || 'default-workspace',
        worker_provider_id: worker.provider_id || undefined,
        worker_model_id: worker.model_id || undefined,
      };
      if (!payload.task_goal.trim()) return toast('Enter the Task Goal to track first.', 'error');
      if (!payload.model_id.trim()) return toast('Enter/fetch a Supervisor Model ID first.', 'error');
      btn.disabled = true; btn.textContent = 'Starting…';
      try {
        const r = await api('/api/supervisor/start-task', { method: 'POST', body: payload });
        onSupervisorChanged?.(r.config);
        closeModal();
        toast('🚀 Auto-Pilot Supervisor ACTIVE — tracking task 24×7!', 'success', 4000);
        if (r.conversationId) await onOpenConversation?.(r.conversationId);
      } catch (err) {
        toast(err.message, 'error', 5000);
        btn.disabled = false; btn.textContent = '🚀 Activate & Start Tracking Task';
      }
    });

    body.querySelector('#sup-clear-logs').addEventListener('click', async () => {
      await api('/api/supervisor/logs', { method: 'DELETE' });
      body.querySelector('#sup-logs-list').innerHTML = `<div class="muted-empty">No supervisor rounds logged yet.</div>`;
      toast('Logs cleared', 'info');
    });
  }

  function showCommandPalette() {
    const actions = [
      { label: 'Auto-Pilot Supervisor (/setup)', hint: 'Setup', run: showSupervisorModal },
      { label: 'Providers & Models', hint: 'AI', run: showProvidersModal },
      { label: 'Cross-Model Memory', hint: 'Memory', run: showMemoryModal },
      { label: 'Skills Loader (SKILL.md)', hint: 'Skills', run: showSkillsModal },
      { label: 'Token Analytics & Optimizer', hint: 'Tokens', run: showTokensModal },
      { label: 'Public Access & Security', hint: 'Share', run: showShareModal },
      { label: 'Settings & DB Backups', hint: 'System', run: showSettingsModal },
      ...(getFlatFiles?.() || []).slice(0, 50).map((f) => ({ label: f, hint: 'File', run: () => onOpenFile(f) })),
    ];
    for (const p of state.providers || []) for (const m of (p.models || []).slice(0, 8)) actions.push({ label: `Model → ${m.model_id}`, hint: p.name, run: () => onSelectModel(p.id, m.model_id) });
    const body = openModal('Command Palette (Ctrl+K)', `<input id="pin" type="text" placeholder="Search files, commands, models..." style="width:100%;padding:10px;border-radius:8px;border:1px solid var(--border-accent);background:var(--bg-0);color:var(--text-0);margin-bottom:10px" /><div id="pl" style="max-height:360px;overflow-y:auto"></div>`);
    const render = (q = '') => {
      const hits = actions.filter((a) => `${a.label} ${a.hint}`.toLowerCase().includes(q.toLowerCase())).slice(0, 30);
      body.querySelector('#pl').innerHTML = hits.map((a, i) => `<div class="popup-item" data-i="${i}"><span>${esc(a.label)}</span><span class="sub">${esc(a.hint)}</span></div>`).join('');
      body.querySelectorAll('.popup-item').forEach((el) => el.addEventListener('click', () => { closeModal(); hits[Number(el.dataset.i)].run(); }));
    };
    render();
    const inp = body.querySelector('#pin'); inp.addEventListener('input', () => render(inp.value)); inp.focus();
  }

  return { providers: showProvidersModal, supervisor: showSupervisorModal, memory: showMemoryModal, skills: showSkillsModal, tokens: showTokensModal, share: showShareModal, settings: showSettingsModal, palette: showCommandPalette };
}
