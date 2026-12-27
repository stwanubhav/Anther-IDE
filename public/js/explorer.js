import { api, esc, formatBytes, toast } from './api.js';

function fileBadge(n) {
  const e = (n.ext || '').toLowerCase();
  if (['.js', '.mjs', '.cjs', '.jsx'].includes(e)) return { cls: 'js', label: e === '.jsx' ? 'JSX' : 'JS' };
  if (['.ts', '.tsx'].includes(e)) return { cls: 'ts', label: e === '.tsx' ? 'TSX' : 'TS' };
  if (e === '.py') return { cls: 'py', label: 'PY' };
  if (['.html', '.htm'].includes(e)) return { cls: 'html', label: 'HTM' };
  if (['.css', '.scss'].includes(e)) return { cls: 'css', label: 'CSS' };
  if (e === '.json') return { cls: 'json', label: '{}' };
  if (e === '.md') return { cls: 'md', label: 'MD' };
  if (['.sh', '.bash', '.ps1'].includes(e)) return { cls: 'sh', label: 'SH' };
  if (n.isImage) return { cls: 'img', label: 'IMG' };
  if (e === '.pdf') return { cls: 'pdf', label: 'PDF' };
  if (['.zip', '.tar', '.gz', '.7z'].includes(e)) return { cls: 'zip', label: 'ZIP' };
  return { cls: '', label: (e.slice(1, 4) || 'TXT').toUpperCase() };
}

const CHEV_SVG = `<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="9 18 15 12 9 6"/></svg>`;
const FOLDER_SVG = `<svg class="tree-folder-icon" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" opacity="0.9"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>`;

export function createExplorer(state, { onOpenFile, onMentionFile }) {
  const treeEl = document.getElementById('file-tree');
  const sideEl = document.getElementById('side-explorer');
  const dropzone = document.getElementById('upload-dropzone');
  const fileInput = document.getElementById('workspace-file-input');
  const filterInput = document.getElementById('explorer-filter-input');
  const targetLabel = document.getElementById('upload-target-label');
  const ctxMenu = document.getElementById('context-menu');
  const searchInput = document.getElementById('workspace-search-input');
  const searchResults = document.getElementById('search-results');
  const expanded = new Set(['']);
  let selectedDir = '', activeFilePath = '', filterQuery = '', flatFiles = [], lastTree = [];

  function setTarget(d) { selectedDir = d || ''; targetLabel.textContent = selectedDir ? `/${selectedDir}` : '/'; }
  function setActiveFile(fp) { activeFilePath = fp || ''; renderTree(); }

  function matchesFilter(node, q) {
    if (!q) return true;
    if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) return true;
    if (node.type === 'dir' && node.children?.length) return node.children.some((c) => matchesFilter(c, q));
    return false;
  }

  function renderNodes(nodes, wrap) {
    for (const n of nodes) {
      if (filterQuery && !matchesFilter(n, filterQuery)) continue;
      if (n.type === 'dir') {
        const open = filterQuery ? true : expanded.has(n.path);
        const row = document.createElement('div');
        row.className = `tree-item ${selectedDir === n.path ? 'selected' : ''}`;
        row.innerHTML = `<span class="tree-chev ${open ? 'open' : ''}">${CHEV_SVG}</span>${FOLDER_SVG}<span class="tree-name" title="${esc(n.path)}">${esc(n.name)}</span>`;
        row.addEventListener('click', () => {
          setTarget(n.path);
          if (expanded.has(n.path)) expanded.delete(n.path); else expanded.add(n.path);
          renderTree();
        });
        row.addEventListener('contextmenu', (e) => showMenu(e, n));
        wrap.appendChild(row);
        if (open && n.children?.length) {
          const cw = document.createElement('div');
          cw.className = 'tree-children';
          renderNodes(n.children, cw);
          wrap.appendChild(cw);
        }
      } else {
        flatFiles.push(n.path);
        const b = fileBadge(n);
        const row = document.createElement('div');
        row.className = `tree-item ${activeFilePath === n.path ? 'active-file' : ''}`;
        row.innerHTML = `<span class="file-badge ${b.cls}">${b.label}</span><span class="tree-name" title="${esc(n.path)}">${esc(n.name)}</span><span class="tree-meta">${n.size > 1024 ? formatBytes(n.size) : ''}</span>`;
        row.addEventListener('click', () => onOpenFile(n.path));
        row.addEventListener('contextmenu', (e) => showMenu(e, n));
        wrap.appendChild(row);
      }
    }
  }

  function renderTree() {
    flatFiles = []; treeEl.innerHTML = '';
    if (!lastTree.length) {
      treeEl.innerHTML = `<div class="muted-empty" style="padding:12px">Workspace is empty. Drop files or click Upload above.</div>`;
      return;
    }
    renderNodes(lastTree, treeEl);
    if (!treeEl.children.length) {
      treeEl.innerHTML = `<div class="muted-empty" style="padding:12px">No files match "${esc(filterQuery)}".</div>`;
    }
  }

  async function refresh() {
    try {
      const d = await api(`/api/workspace/tree?projectId=${encodeURIComponent(state.projectId || '')}&depth=5`);
      lastTree = d.tree || [];
      renderTree();
    } catch (e) { toast(`Explorer error: ${e.message}`, 'error'); }
  }

  async function uploadFiles(list) {
    if (!list?.length) return;
    const files = Array.from(list);
    const hasZip = files.some((f) => f.name.toLowerCase().endsWith('.zip'));
    const extractZip = hasZip ? confirm('ZIP detected! Extract contents into the target directory?') : false;
    const fd = new FormData();
    fd.append('projectId', state.projectId || '');
    fd.append('targetDir', selectedDir);
    fd.append('extractZip', extractZip ? 'true' : 'false');
    for (const f of files) fd.append('files', f);
    try {
      toast(`Uploading ${files.length} file(s)...`, 'info', 1800);
      const r = await api('/api/workspace/upload', { method: 'POST', body: fd });
      toast(`Uploaded ${r.uploaded.length} item(s)!`, 'success');
      await refresh();
      if (r.uploaded.length === 1 && !r.uploaded[0].extracted) onOpenFile(r.uploaded[0].path);
    } catch (e) { toast(`Upload failed: ${e.message}`, 'error'); }
  }

  function showMenu(e, node) {
    e.preventDefault();
    const items = node.type === 'dir'
      ? [{ label: 'New File Here', fn: () => mkFile(node.path) }, { label: 'New Folder Here', fn: () => mkFolder(node.path) }, { label: 'Upload Here', fn: () => { setTarget(node.path); fileInput.click(); } }]
      : [{ label: 'Open', fn: () => onOpenFile(node.path) }, { label: 'Mention in Chat (@)', fn: () => onMentionFile?.(node.path) }, { label: 'Copy Relative Path', fn: () => { navigator.clipboard.writeText(node.path); toast('Path copied', 'success', 1200); } }, { label: 'Download', fn: () => window.open(`/api/workspace/download?path=${encodeURIComponent(node.path)}&projectId=${encodeURIComponent(state.projectId || '')}`, '_blank') }];
    items.push({ label: 'Rename', fn: async () => { const n = prompt('New path:', node.path); if (n && n !== node.path) { await api('/api/workspace/rename', { method: 'POST', body: { oldPath: node.path, newPath: n, projectId: state.projectId } }); refresh(); } } });
    items.push({ label: 'Delete', danger: true, fn: async () => { if (confirm(`Delete "${node.path}"?`)) { await api(`/api/workspace/entry?path=${encodeURIComponent(node.path)}&projectId=${encodeURIComponent(state.projectId || '')}`, { method: 'DELETE' }); refresh(); } } });
    ctxMenu.innerHTML = items.map((it, i) => `<div class="ctx-menu-item ${it.danger ? 'danger' : ''}" data-i="${i}">${esc(it.label)}</div>`).join('');
    ctxMenu.style.left = `${Math.min(e.clientX, window.innerWidth - 185)}px`;
    ctxMenu.style.top = `${Math.min(e.clientY, window.innerHeight - 230)}px`;
    ctxMenu.classList.remove('hidden');
    ctxMenu.querySelectorAll('.ctx-menu-item').forEach((el) => el.addEventListener('click', () => { ctxMenu.classList.add('hidden'); items[Number(el.dataset.i)].fn(); }));
  }
  document.addEventListener('click', () => ctxMenu.classList.add('hidden'));

  async function mkFile(d = selectedDir) {
    const n = prompt('New file name:', d ? `${d}/` : '');
    if (!n || n.endsWith('/')) return;
    await api('/api/workspace/file', { method: 'PUT', body: { path: n, content: '', projectId: state.projectId } });
    await refresh(); onOpenFile(n);
  }
  async function mkFolder(d = selectedDir) {
    const n = prompt('New folder path:', d ? `${d}/` : '');
    if (!n) return;
    await api('/api/workspace/folder', { method: 'POST', body: { path: n, projectId: state.projectId } });
    expanded.add(n); refresh();
  }

  document.getElementById('btn-new-file').addEventListener('click', () => mkFile());
  document.getElementById('btn-new-folder').addEventListener('click', () => mkFolder());
  document.getElementById('btn-side-upload').addEventListener('click', () => fileInput.click());
  document.getElementById('btn-top-upload').addEventListener('click', () => fileInput.click());
  document.getElementById('btn-refresh-tree').addEventListener('click', refresh);
  dropzone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });
  filterInput?.addEventListener('input', () => { filterQuery = filterInput.value.trim().toLowerCase(); renderTree(); });

  // Drag & drop across the entire explorer sidebar as well as dropzone
  [dropzone, sideEl].forEach((zone) => {
    if (!zone) return;
    ['dragenter', 'dragover'].forEach((ev) => zone.addEventListener(ev, (e) => {
      if (!e.dataTransfer?.types?.includes('Files')) return;
      e.preventDefault(); dropzone.classList.add('dragover');
    }));
    ['dragleave', 'drop'].forEach((ev) => zone.addEventListener(ev, (e) => {
      if (zone === sideEl && ev === 'dragleave' && sideEl.contains(e.relatedTarget)) return;
      e.preventDefault(); dropzone.classList.remove('dragover');
    }));
    zone.addEventListener('drop', (e) => {
      if (e.dataTransfer?.files?.length) uploadFiles(e.dataTransfer.files);
    });
  });

  let st = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(st);
    st = setTimeout(async () => {
      const q = searchInput.value.trim();
      if (!q) { searchResults.innerHTML = `<div class="muted-empty" style="padding:10px">Type to search across all workspace files.</div>`; return; }
      const r = await api(`/api/workspace/search?q=${encodeURIComponent(q)}&projectId=${encodeURIComponent(state.projectId || '')}`);
      searchResults.innerHTML = r.results.length
        ? r.results.map((h) => `<div class="search-hit" data-p="${esc(h.path)}" data-l="${h.line || 0}"><div class="search-hit-file">${esc(h.path)}${h.line ? `:${h.line}` : ''}</div><div class="search-hit-text">${esc(h.text)}</div></div>`).join('')
        : `<div class="muted-empty" style="padding:10px">No matches for "${esc(q)}".</div>`;
      searchResults.querySelectorAll('.search-hit').forEach((el) => el.addEventListener('click', () => onOpenFile(el.dataset.p, { line: Number(el.dataset.l) || 0 })));
    }, 220);
  });

  return { refresh, setActiveFile, triggerUpload: () => fileInput.click(), getFlatFiles: () => flatFiles };
}
