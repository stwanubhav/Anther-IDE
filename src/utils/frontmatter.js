'use strict';

function parseSkillMarkdown(raw, fallbackName = 'custom-skill') {
  const content = String(raw || '').replace(/\r\n/g, '\n');
  const meta = { name: fallbackName, description: '', triggers: [], tags: [], version: '1.0.0' };
  let body = content.trim();

  if (content.startsWith('---\n')) {
    const endIdx = content.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const yamlBlock = content.slice(4, endIdx).trim();
      body = content.slice(endIdx + 4).replace(/^\n+/, '').trim();
      let currentArr = null;
      for (const line of yamlBlock.split('\n')) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        if (currentArr && t.startsWith('- ')) {
          meta[currentArr].push(stripQuotes(t.slice(2).trim()));
          continue;
        }
        currentArr = null;
        const ci = t.indexOf(':');
        if (ci === -1) continue;
        const k = t.slice(0, ci).trim().toLowerCase();
        const v = t.slice(ci + 1).trim();
        if (!v && (k === 'triggers' || k === 'tags')) { meta[k] = []; currentArr = k; continue; }
        if (k === 'triggers' || k === 'tags') {
          const inner = v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
          meta[k] = inner.split(',').map((x) => stripQuotes(x.trim())).filter(Boolean);
        } else if (k === 'name' || k === 'description' || k === 'version') {
          meta[k] = stripQuotes(v);
        }
      }
    }
  }
  if (!meta.name) meta.name = fallbackName;
  if (!meta.description && body) {
    const first = body.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
    meta.description = (first || '').trim().slice(0, 180);
  }
  return { meta, body };
}

function stripQuotes(s) {
  return (s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) ? s.slice(1, -1) : s;
}

function buildSkillMarkdown({ name, description, triggers = [], tags = [], version = '1.0.0', instructions = '' }) {
  const esc = (v) => `"${String(v || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const listify = (val) => (Array.isArray(val) ? val : String(val || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
  return [
    '---',
    `name: ${esc(name)}`,
    `description: ${esc(description)}`,
    `version: ${esc(version)}`,
    `triggers: [${listify(triggers).map(esc).join(', ')}]`,
    `tags: [${listify(tags).map(esc).join(', ')}]`,
    '---',
    '',
    String(instructions || '').trim(),
    '',
  ].join('\n');
}

function slugifySkillName(name) {
  return String(name || 'skill').toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'skill';
}

module.exports = { parseSkillMarkdown, buildSkillMarkdown, slugifySkillName };
