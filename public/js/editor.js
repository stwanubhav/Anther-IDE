import { api, esc, formatBytes, toast } from './api.js';
import { renderMarkdown, enhanceCodeBlocks } from './markdown.js';

const MODE_MAP = { '.js':'javascript','.mjs':'javascript','.cjs':'javascript','.jsx':'javascript','.ts':'javascript','.tsx':'javascript','.json':'application/json','.py':'python','.html':'htmlmixed','.htm':'htmlmixed','.xml':'xml','.svg':'xml','.css':'css','.scss':'css','.md':'markdown','.sql':'sql','.sh':'shell','.bash':'shell','.ps1':'shell','.yml':'yaml','.yaml':'yaml','.go':'go','.c':'text/x-csrc','.cpp':'text/x-c++src','.h':'text/x-csrc','.java':'text/x-java','.cs':'text/x-csharp' };
const LANG_LABEL = { '.js':'JavaScript','.ts':'TypeScript','.tsx':'TSX','.jsx':'JSX','.json':'JSON','.py':'Python','.html':'HTML','.css':'CSS','.md':'Markdown','.sql':'SQL','.sh':'Bash','.ps1':'PowerShell','.yml':'YAML','.yaml':'YAML','.go':'Go','.c':'C','.cpp':'C++','.java':'Java','.cs':'C#','.svg':'SVG' };

export function createEditor(state, { onFileSaved, onActiveFileChange, onRunPython } = {}) {
  const host = document.getElementById('codemirror-host');
  const welcome = document.getElementById('editor-welcome');
  const tabsEl = document.getElementById('editor-tabs');
  const breadcrumbs = document.getElementById('editor-breadcrumbs');
  const mdPreview = document.getElementById('markdown-preview');
  const mediaPreview = document.getElementById('media-preview');
  const btnMdPreview = document.getElementById('btn-md-preview');
  const btnSave = document.getElementById('btn-save-file');
  const btnRunPy = document.getElementById('btn-run-python');
  const btnFind = document.getElementById('btn-editor-find');
  const btnWrap = document.getElementById('btn-editor-wrap');
  const btnCopyPath = document.getElementById('btn-copy-path');
  const statusCursor = document.getElementById('status-cursor');
  const statusLang = document.getElementById('status-lang');
  let cm = null, suppressChange = false, showMdPreview = false, wordWrap = false;
  const tabs = [];
  let activePath = null;

  function ensureCm() {
    if (cm) return cm;
    cm = window.CodeMirror(host, {
      value: '', mode: 'javascript', lineNumbers: true, matchBrackets: true,
      autoCloseBrackets: true, tabSize: 2, indentWithTabs: false, lineWrapping: wordWrap,
      extraKeys: { 'Ctrl-S': () => saveActive(), 'Cmd-S': () => saveActive() },
    });
    cm.on('change', () => {
      if (suppressChange || !activePath) return;
      const tab = tabs.find((t) => t.path === activePath);
      if (!tab) return;
      tab.content = cm.getValue();
      tab.dirty = tab.content !== tab.savedContent;
      renderTabs();
      if (showMdPreview && tab.ext === '.md') { mdPreview.innerHTML = renderMarkdown(tab.content); enhanceCodeBlocks(mdPreview); }
    });
    cm.on('cursorActivity', () => {
      const c = cm.getCursor();
      statusCursor.textContent = `Ln ${c.line + 1}, Col ${c.ch + 1}`;
    });
    return cm;
  }

  function renderTabs() {
    tabsEl.innerHTML = tabs.map((t) => `<div class="editor-tab ${t.path === activePath ? 'active' : ''}" data-path="${esc(t.path)}" title="${esc(t.path)}"><span>${esc(t.name)}</span>${t.dirty ? '<span class="tab-dirty" title="Unsaved changes"></span>' : ''}<span class="tab-close" data-close="${esc(t.path)}">×</span></div>`).join('');
    tabsEl.querySelectorAll('.editor-tab').forEach((el) => el.addEventListener('click', (e) => {
      if (e.target.dataset.close) closeTab(e.target.dataset.close);
      else activateTab(el.dataset.path);
    }));
  }

  function renderBreadcrumbs(fp) {
    if (!breadcrumbs) return;
    if (!fp) { breadcrumbs.classList.add('hidden'); breadcrumbs.innerHTML = ''; return; }
    const parts = fp.split('/').filter(Boolean);
    breadcrumbs.classList.remove('hidden');
    breadcrumbs.innerHTML = ['workspace', ...parts]
      .map((p, i, arr) => i === arr.length - 1 ? `<span class="crumb-last">${esc(p)}</span>` : `<span>${esc(p)}</span><span class="crumb-sep">/</span>`)
      .join('');
  }

  function setToolbarVisible({ text = false, md = false, py = false, any = false }) {
    btnSave?.classList.toggle('hidden', !text);
    btnFind?.classList.toggle('hidden', !text);
    btnWrap?.classList.toggle('hidden', !text);
    btnCopyPath?.classList.toggle('hidden', !any);
    btnMdPreview?.classList.toggle('hidden', !md);
    btnRunPy?.classList.toggle('hidden', !py);
    btnMdPreview?.classList.toggle('active', Boolean(md && showMdPreview));
    btnWrap?.classList.toggle('active', wordWrap);
  }

  function activateTab(fp) {
    activePath = fp;
    state.activeFile = fp ? { path: fp } : null;
    onActiveFileChange?.(fp);
    renderBreadcrumbs(fp);
    const tab = tabs.find((t) => t.path === fp);
    if (!tab) {
      welcome.classList.remove('hidden'); host.classList.add('hidden'); mdPreview.classList.add('hidden'); mediaPreview.classList.add('hidden');
      setToolbarVisible({ text: false, md: false, any: false });
      statusLang.textContent = 'Plain Text';
      renderTabs();
      return;
    }
    welcome.classList.add('hidden');
    statusLang.textContent = LANG_LABEL[tab.ext] || (tab.ext ? tab.ext.slice(1).toUpperCase() : 'Plain Text');
    const rawUrl = `/api/workspace/raw?path=${encodeURIComponent(tab.path)}&projectId=${encodeURIComponent(state.projectId || '')}`;
    const dlUrl = `/api/workspace/download?path=${encodeURIComponent(tab.path)}&projectId=${encodeURIComponent(state.projectId || '')}`;
    if (tab.isImage && tab.ext !== '.svg') {
      host.classList.add('hidden'); mdPreview.classList.add('hidden'); mediaPreview.classList.remove('hidden');
      setToolbarVisible({ text: false, md: false, any: true });
      mediaPreview.innerHTML = `<img src="${rawUrl}" alt="${esc(tab.name)}" /><div style="color:var(--text-2);font-size:12px;font-family:var(--font-mono)">${esc(tab.path)} • ${formatBytes(tab.size)}</div><a class="btn btn-ghost btn-sm" href="${dlUrl}">Download Image</a>`;
    } else if (tab.isPdf) {
      host.classList.add('hidden'); mdPreview.classList.add('hidden'); mediaPreview.classList.remove('hidden');
      setToolbarVisible({ text: false, md: false, any: true });
      mediaPreview.innerHTML = `<iframe src="${rawUrl}"></iframe>`;
    } else if (tab.isBinary) {
      host.classList.add('hidden'); mdPreview.classList.add('hidden'); mediaPreview.classList.remove('hidden');
      setToolbarVisible({ text: false, md: false, any: true });
      mediaPreview.innerHTML = `<div style="color:var(--text-1)">Binary file: <strong>${esc(tab.name)}</strong> (${formatBytes(tab.size)})</div><a class="btn btn-primary btn-sm" href="${dlUrl}">Download File</a>`;
    } else {
      mediaPreview.classList.add('hidden');
      setToolbarVisible({ text: true, md: tab.ext === '.md', py: tab.ext === '.py', any: true });
      if (showMdPreview && tab.ext === '.md') {
        host.classList.add('hidden'); mdPreview.classList.remove('hidden');
        mdPreview.innerHTML = renderMarkdown(tab.content); enhanceCodeBlocks(mdPreview);
      } else {
        mdPreview.classList.add('hidden'); host.classList.remove('hidden');
        const inst = ensureCm(); suppressChange = true;
        inst.setOption('mode', MODE_MAP[tab.ext] || 'javascript');
        inst.setValue(tab.content || ''); inst.clearHistory();
        suppressChange = false; setTimeout(() => inst.refresh(), 10);
      }
    }
    renderTabs();
  }

  async function openFile(fp, { line = 0 } = {}) {
    try {
      const ex = tabs.find((t) => t.path === fp);
      if (ex) {
        activateTab(fp);
        if (line > 0 && cm && !ex.isBinary) { cm.setCursor({ line: line - 1, ch: 0 }); cm.focus(); }
        return;
      }
      const f = await api(`/api/workspace/file?path=${encodeURIComponent(fp)}&projectId=${encodeURIComponent(state.projectId || '')}`);
      tabs.push({ path: f.path, name: f.name, ext: f.ext || '', content: f.content ?? '', savedContent: f.content ?? '', dirty: false, isImage: f.isImage, isPdf: f.isPdf, isBinary: f.isBinary, size: f.size || 0 });
      activateTab(f.path);
      if (line > 0 && cm && !f.isBinary) { cm.setCursor({ line: line - 1, ch: 0 }); cm.focus(); }
    } catch (e) { toast(`Open failed: ${e.message}`, 'error'); }
  }

  async function reloadFileIfOpen(fp) {
    const tab = tabs.find((t) => t.path === fp);
    if (!tab || tab.dirty) return;
    try {
      const f = await api(`/api/workspace/file?path=${encodeURIComponent(fp)}&projectId=${encodeURIComponent(state.projectId || '')}`);
      tab.content = f.content ?? ''; tab.savedContent = f.content ?? '';
      if (activePath === fp && cm && !tab.isBinary) { suppressChange = true; cm.setValue(tab.content); suppressChange = false; }
    } catch (_) {}
  }

  async function saveActive() {
    if (!activePath) return;
    const tab = tabs.find((t) => t.path === activePath);
    if (!tab || tab.isBinary) return;
    try {
      await api('/api/workspace/file', { method: 'PUT', body: { path: tab.path, content: tab.content, projectId: state.projectId } });
      tab.savedContent = tab.content; tab.dirty = false; renderTabs();
      toast(`Saved ${tab.name}`, 'success', 1400); onFileSaved?.(tab.path);
    } catch (e) { toast(`Save failed: ${e.message}`, 'error'); }
  }

  function closeTab(fp) {
    const idx = tabs.findIndex((t) => t.path === fp);
    if (idx === -1) return;
    if (tabs[idx].dirty && !confirm(`Close ${tabs[idx].name} without saving?`)) return;
    tabs.splice(idx, 1);
    if (activePath === fp) activateTab(tabs[Math.min(idx, tabs.length - 1)]?.path || null);
    else renderTabs();
  }

  btnSave?.addEventListener('click', saveActive);
  btnRunPy?.addEventListener('click', async () => { if (!activePath) return; const tab = tabs.find((t) => t.path === activePath); if (tab?.dirty) await saveActive(); onRunPython?.(activePath); });
  btnMdPreview?.addEventListener('click', () => { showMdPreview = !showMdPreview; activateTab(activePath); });
  btnFind?.addEventListener('click', () => { if (cm) { cm.focus(); cm.execCommand('find'); } });
  btnWrap?.addEventListener('click', () => { wordWrap = !wordWrap; btnWrap.classList.toggle('active', wordWrap); if (cm) { cm.setOption('lineWrapping', wordWrap); cm.refresh(); } });
  btnCopyPath?.addEventListener('click', () => { if (activePath) { navigator.clipboard.writeText(activePath); toast('Copied path', 'success', 1200); } });

  return {
    openFile, saveActive, reloadFileIfOpen, refresh: () => cm?.refresh(),
    applySettings(s) {
      if (s['editor.word_wrap'] !== undefined) { wordWrap = s['editor.word_wrap'] === 'true'; btnWrap?.classList.toggle('active', wordWrap); }
      if (!cm) return;
      if (s['editor.tab_size']) cm.setOption('tabSize', Number(s['editor.tab_size']) || 2);
      if (s['editor.word_wrap']) cm.setOption('lineWrapping', wordWrap);
      if (s['editor.font_size']) { cm.getWrapperElement().style.fontSize = `${Number(s['editor.font_size']) || 14}px`; cm.refresh(); }
    },
  };
}
