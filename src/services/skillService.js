'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { PATHS, ensureDirectories } = require('../config');
const { getDb, getSetting } = require('../db');
const { parseSkillMarkdown, buildSkillMarkdown, slugifySkillName } = require('../utils/frontmatter');
const { estimateTextTokens } = require('../utils/tokens');

const BUILTIN_SKILLS = [
  {
    slug: 'code-architect',
    name: 'Code Architect',
    description: 'Design clean, scalable, modular architectures and step-by-step plans.',
    triggers: ['architect', 'architecture', 'design pattern', 'refactor', 'structure', 'modular'],
    tags: ['engineering', 'planning'],
    instructions: `# Code Architect Skill\n1. Map out module boundaries and data flow before editing.\n2. Favor small cohesive files and clear interfaces.\n3. Update your task plan before multi-file changes.`,
  },
  {
    slug: 'debugger-pro',
    name: 'Systematic Debugger',
    description: 'Diagnose bugs, stack traces, build errors, and runtime failures methodically.',
    triggers: ['bug', 'error', 'crash', 'exception', 'fix', 'debug', 'not working', 'failed'],
    tags: ['debugging'],
    instructions: `# Systematic Debugger Skill\n1. Read the exact error and surrounding code with \`read_file\`.\n2. Identify root cause before patching.\n3. Apply a minimal fix with \`edit_file\` and verify with \`run_command\`.`,
  },
  {
    slug: 'ui-craft',
    name: 'Modern UI Designer',
    description: 'Build polished, responsive, accessible web interfaces.',
    triggers: ['ui', 'css', 'frontend', 'html', 'design', 'layout', 'dashboard', 'theme'],
    tags: ['frontend'],
    instructions: `# Modern UI Designer Skill\n1. Use cohesive CSS design tokens and strong contrast.\n2. Include hover, focus, empty, and error states.\n3. Make layouts responsive across viewports.`,
  },
];

function seedBuiltinSkills() {
  ensureDirectories();
  for (const s of BUILTIN_SKILLS) {
    const f = path.join(PATHS.skills, s.slug, 'SKILL.md');
    if (!fs.existsSync(f)) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, buildSkillMarkdown(s), 'utf8');
    }
  }
}

function syncSkillsFromDisk() {
  ensureDirectories();
  seedBuiltinSkills();
  const db = getDb();
  let synced = 0;

  function scanSkillDir(dir) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const candidate = path.join(full, 'SKILL.md');
        if (fs.existsSync(candidate)) {
          ingestSkillFile(db, candidate, entry.name);
          synced++;
        } else {
          scanSkillDir(full);
        }
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        ingestSkillFile(db, full, entry.name.replace(/\.md$/i, ''));
        synced++;
      }
    }
  }

  scanSkillDir(PATHS.skills);
  return { synced };
}

function ingestSkillFile(db, skillFile, fallbackSlug) {
  const raw = fs.readFileSync(skillFile, 'utf8');
  const { meta, body } = parseSkillMarkdown(raw, fallbackSlug);
  const slug = slugifySkillName(meta.name || fallbackSlug);
  const tokEst = estimateTextTokens(body);
  const existing = db.prepare('SELECT id FROM skills WHERE slug = ?').get(slug);
  if (existing) {
    db.prepare(`UPDATE skills SET name=?, description=?, version=?, triggers_json=?, tags_json=?, instructions=?, file_path=?, token_estimate=?, updated_at=datetime('now') WHERE id=?`)
      .run(meta.name || slug, meta.description || '', meta.version || '1.0.0', JSON.stringify(meta.triggers || []), JSON.stringify(meta.tags || []), body, skillFile, tokEst, existing.id);
  } else {
    db.prepare(`INSERT INTO skills (id, slug, name, description, version, triggers_json, tags_json, instructions, file_path, scope, enabled, auto_load, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'global', 1, 1, ?)`)
      .run(crypto.randomUUID(), slug, meta.name || slug, meta.description || '', meta.version || '1.0.0', JSON.stringify(meta.triggers || []), JSON.stringify(meta.tags || []), body, skillFile, tokEst);
  }
}

function formatRow(r) {
  if (!r) return null;
  let triggers = [], tags = [];
  try { triggers = JSON.parse(r.triggers_json || '[]'); } catch (_) {}
  try { tags = JSON.parse(r.tags_json || '[]'); } catch (_) {}
  return { ...r, triggers, tags, enabled: Boolean(r.enabled), auto_load: Boolean(r.auto_load) };
}

function listSkills({ enabledOnly = false, projectId = null } = {}) {
  const clauses = [], params = [];
  if (enabledOnly) clauses.push('enabled = 1');
  if (projectId) { clauses.push("(scope = 'global' OR project_id = ?)"); params.push(projectId); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return getDb().prepare(`SELECT * FROM skills ${where} ORDER BY enabled DESC, name ASC`).all(...params).map(formatRow);
}

function getSkillByIdOrSlug(id) {
  return formatRow(getDb().prepare('SELECT * FROM skills WHERE id=? OR LOWER(slug)=LOWER(?) OR LOWER(name)=LOWER(?)').get(id, id, id));
}

function saveSkill({ id = null, name, description = '', version = '1.0.0', triggers = [], tags = [], instructions = '', enabled = true, auto_load = true, scope = 'global', projectId = null }) {
  ensureDirectories();
  const db = getDb();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Skill name is required');
  const slug = slugifySkillName(cleanName);
  const tArr = (Array.isArray(triggers) ? triggers : String(triggers || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
  const gArr = (Array.isArray(tags) ? tags : String(tags || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
  const skillFile = path.join(PATHS.skills, slug, 'SKILL.md');
  fs.mkdirSync(path.dirname(skillFile), { recursive: true });
  fs.writeFileSync(skillFile, buildSkillMarkdown({ name: cleanName, description, version, triggers: tArr, tags: gArr, instructions }), 'utf8');
  const tokEst = estimateTextTokens(instructions);
  const existing = id ? db.prepare('SELECT id FROM skills WHERE id = ?').get(id) : db.prepare('SELECT id FROM skills WHERE slug = ?').get(slug);
  if (existing) {
    db.prepare(`UPDATE skills SET slug=?, name=?, description=?, version=?, triggers_json=?, tags_json=?, instructions=?, file_path=?, scope=?, project_id=?, enabled=?, auto_load=?, token_estimate=?, updated_at=datetime('now') WHERE id=?`)
      .run(slug, cleanName, description, version, JSON.stringify(tArr), JSON.stringify(gArr), instructions, skillFile, scope, scope === 'project' ? projectId : null, enabled ? 1 : 0, auto_load ? 1 : 0, tokEst, existing.id);
    return getSkillByIdOrSlug(existing.id);
  }
  const newId = crypto.randomUUID();
  db.prepare(`INSERT INTO skills (id, slug, name, description, version, triggers_json, tags_json, instructions, file_path, scope, project_id, enabled, auto_load, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(newId, slug, cleanName, description, version, JSON.stringify(tArr), JSON.stringify(gArr), instructions, skillFile, scope, scope === 'project' ? projectId : null, enabled ? 1 : 0, auto_load ? 1 : 0, tokEst);
  return getSkillByIdOrSlug(newId);
}

function toggleSkill(id, patch) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
  if (!cur) throw new Error('Skill not found');
  db.prepare("UPDATE skills SET enabled=?, auto_load=?, updated_at=datetime('now') WHERE id=?")
    .run(patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled, patch.auto_load !== undefined ? (patch.auto_load ? 1 : 0) : cur.auto_load, id);
  return getSkillByIdOrSlug(id);
}

function deleteSkill(id) {
  const db = getDb();
  const cur = db.prepare('SELECT * FROM skills WHERE id = ?').get(id);
  if (!cur) return { deleted: false };
  db.prepare('DELETE FROM skills WHERE id = ?').run(id);
  if (cur.file_path && cur.file_path.startsWith(PATHS.skills)) {
    try {
      const parent = path.dirname(cur.file_path);
      if (parent !== PATHS.skills && fs.existsSync(parent)) fs.rmSync(parent, { recursive: true, force: true });
      else if (fs.existsSync(cur.file_path)) fs.unlinkSync(cur.file_path);
    } catch (_) {}
  }
  return { deleted: true, id };
}

function importSkillFromUpload(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const imported = [];
  if (ext === '.zip') {
    const zip = new AdmZip(file.path);
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory || !entry.entryName.toLowerCase().endsWith('.md')) continue;
      const raw = entry.getData().toString('utf8');
      const base = path.basename(path.dirname(entry.entryName));
      const fallback = base && base !== '.' ? base : path.basename(entry.entryName, '.md');
      const { meta, body } = parseSkillMarkdown(raw, fallback);
      imported.push(saveSkill({ name: meta.name, description: meta.description, version: meta.version, triggers: meta.triggers, tags: meta.tags, instructions: body }));
    }
  } else {
    const raw = fs.readFileSync(file.path, 'utf8');
    const { meta, body } = parseSkillMarkdown(raw, path.basename(file.originalname || 'skill.md', ext));
    imported.push(saveSkill({ name: meta.name, description: meta.description, version: meta.version, triggers: meta.triggers, tags: meta.tags, instructions: body }));
  }
  try { fs.unlinkSync(file.path); } catch (_) {}
  return imported;
}

function buildSkillContextBlock({ userText = '', forcedSlugs = [], projectId = null } = {}) {
  const all = listSkills({ enabledOnly: true, projectId });
  if (!all.length) return { text: '', loaded: [], catalogCount: 0, tokensSaved: 0 };
  const lazy = getSetting('optimizer.lazy_skill_loading', 'true') === 'true';
  const qLower = String(userText || '').toLowerCase();
  const forcedSet = new Set((forcedSlugs || []).map((s) => String(s).toLowerCase()));
  const loaded = [], catalog = [];
  let tokensSaved = 0;
  for (const s of all) {
    const hit = !lazy || forcedSet.has(s.slug.toLowerCase()) || forcedSet.has(s.id.toLowerCase()) || qLower.includes(`/${s.slug.toLowerCase()}`) || (s.auto_load && ((s.triggers || []).some((t) => t && qLower.includes(String(t).toLowerCase())) || (s.name && qLower.includes(s.name.toLowerCase()))));
    if (hit) loaded.push(s);
    else { catalog.push(s); tokensSaved += s.token_estimate || estimateTextTokens(s.instructions); }
  }
  const bump = getDb().prepare('UPDATE skills SET load_count = load_count + 1 WHERE id = ?');
  for (const s of loaded) bump.run(s.id);
  const parts = [];
  if (catalog.length) {
    parts.push('## Available Skills Catalog (Lazy Loaded)\nCall `load_skill` with the slug if needed:\n' + catalog.map((s) => `- \`${s.slug}\`: ${s.description}`).join('\n'));
  }
  if (loaded.length) {
    parts.push('## Active Loaded Skills\n' + loaded.map((s) => `### Skill: ${s.name} (\`${s.slug}\`)\n${s.instructions}`).join('\n\n'));
  }
  return { text: parts.join('\n\n'), loaded, catalogCount: catalog.length, tokensSaved };
}

module.exports = { syncSkillsFromDisk, listSkills, getSkillByIdOrSlug, saveSkill, toggleSkill, deleteSkill, importSkillFromUpload, buildSkillContextBlock };
