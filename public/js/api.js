export function getAuthToken() { return localStorage.getItem('aether_token') || ''; }
export function setAuthToken(tok) { if (tok) localStorage.setItem('aether_token', tok); else localStorage.removeItem('aether_token'); }

export async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const token = getAuthToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  let body = opts.body;
  if (body && !(body instanceof FormData) && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(path, { ...opts, headers, body });
  if (res.status === 401 && !path.includes('/auth/')) {
    window.dispatchEvent(new CustomEvent('aether:auth-required'));
    throw new Error('Authentication required');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) throw new Error((data && data.error) || (typeof data === 'string' ? data : `HTTP ${res.status}`));
  return data;
}

export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export function formatBytes(b = 0) {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}
export function formatTokens(n = 0) {
  const v = Number(n) || 0;
  return v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}k` : String(v);
}
export function formatUsd(u = 0) {
  const v = Number(u) || 0;
  return v === 0 ? '$0.00' : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}
export function toast(msg, type = 'info', ms = 3200) {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.25s'; setTimeout(() => el.remove(), 260); }, ms);
}
export function openModal(title, html, { wide = false } = {}) {
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = html;
  document.getElementById('modal-container').style.width = wide ? 'min(1080px, 96vw)' : 'min(900px, 95vw)';
  document.getElementById('modal-backdrop').classList.remove('hidden');
  return document.getElementById('modal-body');
}
export function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').innerHTML = '';
}
