import { esc, openModal, getAuthToken } from './api.js';
import { renderMarkdown, enhanceCodeBlocks } from './markdown.js';

export function createTerminal() {
  const termOut = document.getElementById('terminal-output');
  const termInput = document.getElementById('terminal-input');
  const termWsDot = document.getElementById('term-ws-dot');
  const logList = document.getElementById('agent-log-list');
  const logFilter = document.getElementById('agent-log-filter');
  const logCount = document.getElementById('log-count');
  const artList = document.getElementById('artifacts-list');
  const artCount = document.getElementById('artifact-count');
  let ws = null, history = [], hIdx = -1, artifacts = [], logs = [], activeBottom = 'terminal';

  function append(text) {
    termOut.textContent += text;
    if (termOut.textContent.length > 60000) termOut.textContent = termOut.textContent.slice(-45000);
    termOut.scrollTop = termOut.scrollHeight;
  }

  function sendCommand(cmd) {
    if (!cmd?.trim()) return;
    history.push(cmd); hIdx = history.length;
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'input', data: cmd + '\n' }));
    else { append('[Reconnecting shell…]\n'); connect(); }
  }

  function connect() {
    if (ws) try { ws.close(); } catch (_) {}
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const tok = getAuthToken();
    ws = new WebSocket(`${proto}//${location.host}/ws/terminal${tok ? `?token=${encodeURIComponent(tok)}` : ''}`);
    ws.onopen = () => termWsDot?.classList.add('live');
    ws.onmessage = (e) => {
      try {
        const m = JSON.parse(e.data);
        if (m.type === 'ready') { termWsDot?.classList.add('live'); append(`[Shell connected in ${m.cwd}]\n`); }
        else if (m.type === 'output') append(m.data);
        else if (m.type === 'exit') append(`\n[Shell exited (${m.code})]\n`);
      } catch (_) { append(String(e.data)); }
    };
    ws.onclose = () => { termWsDot?.classList.remove('live'); append('[Terminal disconnected]\n'); };
  }

  termInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const cmd = termInput.value; termInput.value = '';
      sendCommand(cmd);
    } else if (e.key === 'ArrowUp' && hIdx > 0) termInput.value = history[--hIdx] || '';
    else if (e.key === 'ArrowDown') { hIdx = Math.min(history.length, hIdx + 1); termInput.value = history[hIdx] || ''; }
  });

  document.querySelectorAll('.term-quick-btn').forEach((b) => b.addEventListener('click', () => {
    document.querySelector('.bottom-tab[data-bottom="terminal"]')?.click();
    sendCommand(b.dataset.cmd);
  }));

  document.getElementById('btn-term-restart').addEventListener('click', () => { termOut.textContent = ''; connect(); });
  document.getElementById('btn-term-clear').addEventListener('click', () => {
    if (activeBottom === 'logs') { logs = []; renderLogs(); }
    else termOut.textContent = '';
  });

  document.querySelectorAll('.bottom-tab').forEach((b) => b.addEventListener('click', () => {
    activeBottom = b.dataset.bottom;
    document.querySelectorAll('.bottom-tab').forEach((x) => x.classList.remove('active'));
    document.querySelectorAll('.bottom-content').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    document.getElementById(`bottom-${activeBottom}`).classList.add('active');
  }));

  function renderLogs() {
    const q = (logFilter?.value || '').trim().toLowerCase();
    if (logCount) {
      logCount.textContent = String(logs.length);
      logCount.classList.toggle('hidden', !logs.length);
    }
    const items = q ? logs.filter((l) => `${l.title} ${l.detail}`.toLowerCase().includes(q)) : logs;
    if (!items.length) {
      logList.innerHTML = `<div class="muted-empty">${logs.length ? 'No matching log entries.' : 'Tool executions and supervisor events appear here.'}</div>`;
      return;
    }
    logList.innerHTML = items.slice(0, 120).map((l) => `<div class="log-entry ${l.isError ? 'error' : ''}"><div style="display:flex;justify-content:space-between;gap:8px"><strong>${esc(l.title)}</strong><span style="color:var(--text-3);font-size:10px">${esc(l.time)}</span></div><div style="color:var(--text-2);margin-top:3px;white-space:pre-wrap">${esc(String(l.detail || '').slice(0, 600))}</div></div>`).join('');
  }
  logFilter?.addEventListener('input', renderLogs);

  function addAgentLog({ title, detail, isError = false }) {
    logs.unshift({ title, detail, isError, time: new Date().toLocaleTimeString([], { hour12: false }) });
    if (logs.length > 200) logs.pop();
    renderLogs();
  }

  function setArtifacts(list) {
    artifacts = Array.isArray(list) ? list : [];
    artCount.textContent = String(artifacts.length);
    artCount.classList.toggle('hidden', !artifacts.length);
    if (!artifacts.length) { artList.innerHTML = `<div class="muted-empty">No artifacts created yet.</div>`; return; }
    artList.innerHTML = artifacts.map((a, i) => `<div class="artifact-card" data-i="${i}"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px"><strong>${esc(a.title)}</strong><span class="badge cyan">${esc(a.kind)}</span></div><div style="font-size:10.5px;color:var(--text-3);margin-top:3px;font-family:var(--font-mono)">${esc(a.updated_at || '')}</div></div>`).join('');
    artList.querySelectorAll('.artifact-card').forEach((el) => el.addEventListener('click', () => {
      const a = artifacts[Number(el.dataset.i)];
      const body = openModal(`Artifact: ${a.title}`, `<div class="markdown-body">${a.kind === 'markdown' || a.kind === 'report' ? renderMarkdown(a.content) : `<pre><code>${esc(a.content)}</code></pre>`}</div>`, { wide: true });
      enhanceCodeBlocks(body);
    }));
  }

  return { connect, addAgentLog, setArtifacts, addArtifact: (a) => { artifacts.unshift(a); setArtifacts(artifacts); } };
}
