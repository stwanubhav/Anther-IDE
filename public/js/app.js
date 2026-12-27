import { api, setAuthToken, closeModal, toast } from './api.js';
import { createEditor } from './editor.js';
import { createExplorer } from './explorer.js';
import { createTerminal } from './terminal.js';
import { createChat } from './chat.js';
import { createModals } from './modals.js';
import { createWorkspaces } from './workspaces.js';

const state = { projectId: 'default-workspace', projects: [], providers: [], skills: [], conversations: [], activeConv: null, activeFile: null, settings: {}, serverInfo: {} };
let editor, explorer, terminal, chat, modals, workspaces;

async function checkAuthAndBoot() {
  try {
    const auth = await api('/api/auth/status');
    if (auth.requireAuth && !auth.authenticated) { document.getElementById('auth-overlay').classList.remove('hidden'); return; }
    document.getElementById('auth-overlay').classList.add('hidden');
    await bootIDE();
  } catch (e) { toast(`Startup error: ${e.message}`, 'error'); }
}

document.getElementById('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('auth-error'); errEl.classList.add('hidden');
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: { password: document.getElementById('auth-password').value } });
    if (r.token) setAuthToken(r.token);
    document.getElementById('auth-overlay').classList.add('hidden');
    await bootIDE();
  } catch (err) { errEl.textContent = err.message; errEl.classList.remove('hidden'); }
});
window.addEventListener('aether:auth-required', () => document.getElementById('auth-overlay').classList.remove('hidden'));

async function bootIDE() {
  if (!editor) {
    terminal = createTerminal();
    explorer = createExplorer(state, { onOpenFile: (p, opts) => { workspaces?.switchTab('editor'); editor.openFile(p, opts); }, onMentionFile: (p) => chat.mentionFile(p) });
    editor = createEditor(state, { onFileSaved: () => explorer.refresh(), onActiveFileChange: (fp) => explorer.setActiveFile(fp), onRunPython: (fp) => workspaces?.runPythonFile(fp) });
    chat = createChat(state, {
      onFileChanged: (p) => { explorer.refresh(); editor.reloadFileIfOpen(p); },
      onArtifact: (art, replace) => (replace ? terminal.setArtifacts(art) : terminal.addArtifact(art)),
      onAgentLog: (e) => terminal.addAgentLog(e),
      getFlatFiles: () => explorer.getFlatFiles(),
    });
    modals = createModals(state, {
      onProvidersChanged: () => chat.populateModelSelector(),
      onSkillsChanged: () => {},
      onSettingsChanged: (s) => { state.settings = s; editor.applySettings(s); },
      onTunnelChanged: updateTunnelBadge,
      onOpenFile: (p) => { workspaces?.switchTab('editor'); editor.openFile(p); },
      getFlatFiles: () => explorer.getFlatFiles(),
      onSelectModel: (pid, mid) => chat.selectModel(pid, mid),
      onOpenConversation: (id) => chat.openConversation(id),
      onSupervisorChanged: (cfg) => chat.syncAutoPilotUI(cfg),
      getSelectedWorker: () => chat.getSelectedPM(),
    });
    workspaces = createWorkspaces(state, {
      onOpenFile: (p) => { workspaces.switchTab('editor'); editor.openFile(p); },
      onRefreshExplorer: () => explorer.refresh(),
      onOpenModal: (name) => modals[name]?.(),
      onOpenConversation: (id) => chat.openConversation(id),
    });
    bindGlobalUI();
    initResizers();
  }

  const [hr, pr, pvr, skr, sr, tr] = await Promise.all([api('/api/health'), api('/api/workspace/projects'), api('/api/providers'), api('/api/skills'), api('/api/settings'), api('/api/tunnel')]);
  state.serverInfo = hr || {}; state.projects = pr.projects || []; state.providers = pvr.providers || []; state.skills = skr.skills || []; state.settings = sr.settings || {};

  if (state.serverInfo.workspaceDir) document.getElementById('status-branch').textContent = `📁 ${state.serverInfo.workspaceDir}`;
  if (state.serverInfo.shellPrompt) document.querySelector('.term-prompt').textContent = state.serverInfo.shellPrompt;

  document.getElementById('project-select').innerHTML = state.projects.map((p) => `<option value="${p.id}" ${p.id === state.projectId ? 'selected' : ''}>📁 ${p.name}</option>`).join('');
  editor.applySettings(state.settings);
  chat.populateModelSelector();
  updateTunnelBadge(tr);
  await explorer.refresh();
  await chat.loadConversations();
  await chat.refreshAutoPilot();
  if (state.conversations.length) await chat.openConversation(state.conversations[0].id);
  terminal.connect();
  if (location.pathname.toLowerCase().replace(/\/+$/, '') === '/setup') {
    modals.supervisor();
  }
}

function updateTunnelBadge(st) {
  document.getElementById('share-dot').classList.toggle('live', st?.status === 'running' && Boolean(st.publicUrl));
  document.getElementById('share-label').textContent = st?.status === 'running' && st.publicUrl ? 'Live' : 'Share';
}

function bindGlobalUI() {
  document.getElementById('project-select').addEventListener('change', async (e) => { state.projectId = e.target.value; await explorer.refresh(); await chat.loadConversations(); });
  document.getElementById('btn-new-project').addEventListener('click', async () => {
    const n = prompt(`New project folder (inside ${state.serverInfo?.workspaceDir || 'workspace'}):`);
    if (!n) return;
    const r = await api('/api/workspace/projects', { method: 'POST', body: { name: n } });
    state.projects.unshift(r.project); state.projectId = r.project.id;
    document.getElementById('project-select').innerHTML = state.projects.map((p) => `<option value="${p.id}" ${p.id === state.projectId ? 'selected' : ''}>📁 ${p.name}</option>`).join('');
    explorer.refresh();
  });
  document.querySelectorAll('.activity-btn[data-side]').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.activity-btn[data-side]').forEach((x) => x.classList.remove('active')); b.classList.add('active');
    document.getElementById('sidebar').classList.remove('hidden'); document.getElementById('resize-left').classList.remove('hidden');
    document.querySelectorAll('.side-panel').forEach((p) => p.classList.remove('active'));
    document.getElementById(`side-${b.dataset.side}`).classList.add('active');
  }));
  document.querySelectorAll('.activity-btn[data-modal]').forEach((b) => b.addEventListener('click', () => modals[b.dataset.modal]?.()));
  document.getElementById('btn-top-tokens').addEventListener('click', () => workspaces ? workspaces.switchTab('cache') : modals.tokens());
  document.getElementById('btn-top-autopilot')?.addEventListener('click', () => modals.supervisor());
  document.getElementById('status-autopilot')?.addEventListener('click', () => modals.supervisor());
  document.getElementById('status-model')?.addEventListener('click', () => modals.providers());
  document.getElementById('btn-top-share').addEventListener('click', () => modals.share());
  document.getElementById('btn-command-palette').addEventListener('click', () => modals.palette());
  const applyTheme = (t) => { document.documentElement.dataset.theme = t === 'vscode' ? 'vscode' : ''; localStorage.setItem('aether_theme', t); };
  applyTheme(localStorage.getItem('aether_theme') || 'obsidian');
  document.getElementById('btn-toggle-theme')?.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'vscode' ? 'obsidian' : 'vscode';
    applyTheme(next); toast(`Theme: ${next === 'vscode' ? 'VS Code Modern Dark' : 'Antigravity Obsidian'}`, 'info', 1400);
  });
  document.getElementById('btn-toggle-sidebar').addEventListener('click', (e) => { const el = document.getElementById('sidebar'); el.classList.toggle('hidden'); document.getElementById('resize-left').classList.toggle('hidden', el.classList.contains('hidden')); e.currentTarget.classList.toggle('active', !el.classList.contains('hidden')); editor.refresh(); });
  document.getElementById('btn-toggle-terminal').addEventListener('click', (e) => { const el = document.getElementById('bottom-panel'); el.classList.toggle('hidden'); document.getElementById('resize-bottom').classList.toggle('hidden', el.classList.contains('hidden')); e.currentTarget.classList.toggle('active', !el.classList.contains('hidden')); editor.refresh(); });
  document.getElementById('btn-toggle-chat').addEventListener('click', (e) => { const el = document.getElementById('chat-pane'); el.classList.toggle('hidden'); document.getElementById('resize-right').classList.toggle('hidden', el.classList.contains('hidden')); e.currentTarget.classList.toggle('active', !el.classList.contains('hidden')); editor.refresh(); });
  document.querySelectorAll('.welcome-action').forEach((b) => b.addEventListener('click', () => b.dataset.action === 'upload' ? explorer.triggerUpload() : modals[b.dataset.action]?.()));
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') closeModal(); });
  window.addEventListener('aether:open-modal', (e) => modals[e.detail]?.());
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); modals.palette(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); editor.saveActive(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); document.getElementById('btn-toggle-sidebar').click(); }
    else if ((e.ctrlKey || e.metaKey) && e.key === '`') { e.preventDefault(); document.getElementById('btn-toggle-terminal').click(); }
    else if (e.key === 'Escape') closeModal();
  });
}

function initResizers() {
  const bindV = (hid, tid, inv) => {
    const h = document.getElementById(hid), t = document.getElementById(tid);
    let drag = false, sx = 0, sw = 0;
    h.addEventListener('mousedown', (e) => { drag = true; sx = e.clientX; sw = t.getBoundingClientRect().width; h.classList.add('dragging'); document.body.style.userSelect = 'none'; });
    window.addEventListener('mousemove', (e) => { if (!drag) return; t.style.width = `${Math.max(180, Math.min(720, sw + (inv ? sx - e.clientX : e.clientX - sx)))}px`; editor?.refresh(); });
    window.addEventListener('mouseup', () => { if (!drag) return; drag = false; h.classList.remove('dragging'); document.body.style.userSelect = ''; });
  };
  bindV('resize-left', 'sidebar', false); bindV('resize-right', 'chat-pane', true);
  const bh = document.getElementById('resize-bottom'), bp = document.getElementById('bottom-panel');
  let bd = false, sy = 0, sh = 0;
  bh.addEventListener('mousedown', (e) => { bd = true; sy = e.clientY; sh = bp.getBoundingClientRect().height; bh.classList.add('dragging'); document.body.style.userSelect = 'none'; });
  window.addEventListener('mousemove', (e) => { if (!bd) return; bp.style.height = `${Math.max(90, Math.min(window.innerHeight * 0.65, sh + (sy - e.clientY)))}px`; editor?.refresh(); });
  window.addEventListener('mouseup', () => { if (!bd) return; bd = false; bh.classList.remove('dragging'); document.body.style.userSelect = ''; });
}

checkAuthAndBoot();
