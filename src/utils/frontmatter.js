'use strict';

const STOPWORDS = new Set([
  'the','and','for','with','from','that','this','into','using','your','will','have','has','can','all','any','are','was','were','not','but','also','use','used','make','create','update','build','from','when','then','them','they','their','what','which','about','more','some','such','each','only','very','just','like','over','under','into','onto','per','via','add','new','file','files','work','mode','step','steps','clean','based','style','default','defaulting','selectable','support','supports','including','include','includes','without','between','across','after','before','through','where','while','how','its','our','you','one','two','three','four','five',
]);

function stripQuotes(s) {
  const t = String(s || '').trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))
    ? t.slice(1, -1)
    : t;
}

/**
 * Parses SKILL.md YAML frontmatter cleanly, including folded/literal multiline scalars
 * (>- , > , | , |-) used by standard Antigravity / Agent Skills.
 */
function parseSkillMarkdown(raw, fallbackName = 'custom-skill') {
  const content = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const meta = { name: fallbackName, description: '', triggers: [], tags: [], version: '1.0.0' };
  let body = content.trim();

  if (content.startsWith('---\n')) {
    const endIdx = content.indexOf('\n---', 4);
    if (endIdx !== -1) {
      const yamlBlock = content.slice(4, endIdx);
      body = content.slice(endIdx + 4).replace(/^\n+/, '').trim();
      const lines = yamlBlock.split('\n');
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const t = line.trim();
        if (!t || t.startsWith('#')) { i++; continue; }
        const ci = t.indexOf(':');
        if (ci === -1) { i++; continue; }
        const k = t.slice(0, ci).trim().toLowerCase();
        const vRaw = t.slice(ci + 1).trim();

        // Multiline block scalar (>-, >, |, |-)
        if (/^[>|][+-]?$/.test(vRaw)) {
          const isFolded = vRaw.startsWith('>');
          const blockLines = [];
          i++;
          while (i < lines.length) {
            const bl = lines[i];
            if (bl.trim() === '') { blockLines.push(''); i++; continue; }
            if (/^\s+/.test(bl)) { blockLines.push(bl.trim()); i++; continue; }
            break;
          }
          const joined = isFolded
            ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
            : blockLines.join('\n').trim();
          if (k === 'name' || k === 'description' || k === 'version') meta[k] = joined;
          continue;
        }

        // YAML list block
        if (!vRaw && (k === 'triggers' || k === 'tags')) {
          meta[k] = [];
          i++;
          while (i < lines.length) {
            const lt = lines[i].trim();
            if (lt.startsWith('- ')) { meta[k].push(stripQuotes(lt.slice(2).trim())); i++; }
            else if (!lt || lt.startsWith('#')) { i++; }
            else break;
          }
          continue;
        }

        if (k === 'triggers' || k === 'tags') {
          const inner = vRaw.startsWith('[') && vRaw.endsWith(']') ? vRaw.slice(1, -1) : vRaw;
          meta[k] = inner.split(',').map((x) => stripQuotes(x.trim())).filter(Boolean);
        } else if (k === 'name' || k === 'description' || k === 'version') {
          meta[k] = stripQuotes(vRaw);
        }
        i++;
      }
    }
  }

  if (!meta.name) meta.name = fallbackName;
  if (!meta.description && body) {
    const first = body.split('\n').find((l) => l.trim() && !l.trim().startsWith('#'));
    meta.description = (first || '').trim().slice(0, 260);
  }
  return { meta, body };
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

/**
 * Extracts useful keyword tokens from a skill's name + description for smart auto-loading
 * when a standard Agent Skill SKILL.md does not declare explicit `triggers: [...]`.
 */
function extractAutoKeywords({ name = '', slug = '', description = '' } = {}) {
  const raw = `${name} ${slug} ${description}`.toLowerCase();
  const tokens = raw.match(/[a-z0-9][a-z0-9._-]{1,}/g) || [];
  const out = new Set();
  for (const tok of tokens) {
    const clean = tok.replace(/^\.+|\.+$/g, '');
    if (clean.length < 3 || STOPWORDS.has(clean)) continue;
    out.add(clean);
    if (clean.includes('-')) {
      for (const part of clean.split('-')) {
        if (part.length >= 3 && !STOPWORDS.has(part)) out.add(part);
      }
    }
  }
  return [...out];
}

module.exports = { parseSkillMarkdown, buildSkillMarkdown, slugifySkillName, extractAutoKeywords };
