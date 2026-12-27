let configured = false;
function ensureCfg() {
  if (configured) return;
  configured = true;
  if (window.marked) {
    window.marked.setOptions({
      gfm: true, breaks: true,
      highlight(code, lang) {
        if (window.hljs) {
          try {
            if (lang && window.hljs.getLanguage(lang)) return window.hljs.highlight(code, { language: lang }).value;
            return window.hljs.highlightAuto(code).value;
          } catch (_) {}
        }
        return code;
      },
    });
  }
}
export function renderMarkdown(md) {
  ensureCfg();
  const raw = String(md || '');
  if (!window.marked) return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br/>');
  return window.marked.parse(raw).replace(/<script[\s\S]*?<\/script>/gi, '').replace(/\son\w+="[^"]*"/gi, '').replace(/\son\w+='[^']*'/gi, '');
}
export function enhanceCodeBlocks(container) {
  if (!container) return;
  container.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('.code-copy-btn')) return;
    const btn = document.createElement('button');
    btn.className = 'code-copy-btn';
    btn.textContent = 'Copy';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      navigator.clipboard.writeText(pre.querySelector('code')?.textContent || pre.textContent).then(() => {
        btn.textContent = 'Copied!';
        setTimeout(() => (btn.textContent = 'Copy'), 1500);
      });
    });
    pre.appendChild(btn);
  });
}
