'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { PATHS, ensureDirectories } = require('../config');
const { getDb, getSetting } = require('../db');
const { parseSkillMarkdown, buildSkillMarkdown, slugifySkillName, extractAutoKeywords } = require('../utils/frontmatter');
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

const IGNORE_ASSET_DIRS = new Set(['node_modules', '.git', '__pycache__']);
const STRONG_TERMS = new Set(['pptx', 'ppt', 'powerpoint', 'pyq', 'docx', 'xlsx', 'pdf', 'slide', 'slides', 'deck']);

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

function getWorkspaceSkillRoots() {
  return [
    PATHS.skills,
    path.join(PATHS.workspace, '.agents', 'skills'),
    path.join(PATHS.workspace, '.agent', 'skills'),
  ];
}

function listSkillBundleFiles(skillFilePath) {
  if (!skillFilePath) return [];
  const base = path.dirname(skillFilePath);
  if (!fs.existsSync(base)) return [];
  const out = [];
  function walk(dir, rel = '') {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (IGNORE_ASSET_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, r);
      else if (r !== 'SKILL.md') out.push(r);
    }
  }
  walk(base);
  return out.slice(0, 60);
}

function formatLoadedSkill(s) {
  if (!s) return '';
  const skillDir = s.file_path ? path.dirname(s.file_path) : '';
  const bundle = listSkillBundleFiles(s.file_path);
  const metaLines = [
    `### Skill: ${s.name} (\`${s.slug}\`)`,
    skillDir ? `**Skill Directory:** \`${skillDir}\`` : '',
    bundle.length
      ? `**Bundled Files (use these exact scripts/references/resources!):**\n${bundle.map((f) => `- \`${path.join(skillDir, f).replace(/\\/g, '/')}\``).join('\n')}`
      : '',
    '',
    s.instructions,
  ];
  return metaLines.filter((l, i) => l !== '' || i === metaLines.length - 2).join('\n');
}

function syncSkillsFromDisk() {
  ensureDirectories();
  seedBuiltinSkills();
  const db = getDb();
  let synced = 0;

  // Map slug -> { file, bundleCount } so workspace/.agents/skills (with scripts/resources) takes precedence!
  const discovered = new Map();

  function scanRoot(rootDir, { allowTopLevelMd = false } = {}) {
    if (!fs.existsSync(rootDir)) return;
    let entries = [];
    try { entries = fs.readdirSync(rootDir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const full = path.join(rootDir, entry.name);
      if (entry.isDirectory()) {
        const candidate = path.join(full, 'SKILL.md');
        if (fs.existsSync(candidate)) {
          const raw = fs.readFileSync(candidate, 'utf8');
          const { meta } = parseSkillMarkdown(raw, entry.name);
          const slug = slugifySkillName(meta.name || entry.name);
          const bundleCount = listSkillBundleFiles(candidate).length;
          const prev = discovered.get(slug);
          // Prefer whichever copy has more bundled files (scripts/resources/references)
          if (!prev || bundleCount >= prev.bundleCount) {
            discovered.set(slug, { file: candidate, fallbackSlug: entry.name, bundleCount });
          }
        }
      } else if (allowTopLevelMd && entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const fallback = entry.name.replace(/\.md$/i, '');
        const raw = fs.readFileSync(full, 'utf8');
        const { meta } = parseSkillMarkdown(raw, fallback);
        const slug = slugifySkillName(meta.name || fallback);
        if (!discovered.has(slug)) discovered.set(slug, { file: full, fallbackSlug: fallback, bundleCount: 0 });
      }
    }
  }

  for (const rootDir of getWorkspaceSkillRoots()) {
    scanRoot(rootDir, { allowTopLevelMd: rootDir === PATHS.skills });
  }

  // Clean up bogus auto-imported `references` skill created by the old zip importer bug
  try {
    const bogus = db.prepare("SELECT id, file_path FROM skills WHERE slug='references'").get();
    if (bogus && bogus.file_path && bogus.file_path.startsWith(PATHS.skills)) {
      const txt = fs.existsSync(bogus.file_path) ? fs.readFileSync(bogus.file_path, 'utf8') : '';
      if (txt.includes('All templates use 16:9 widescreen') || !fs.existsSync(path.join(path.dirname(bogus.file_path), 'scripts'))) {
        deleteSkill(bogus.id);
        discovered.delete('references');
      }
    }
  } catch (_) {}

  for (const info of discovered.values()) {
    ingestSkillFile(db, info.file, info.fallbackSlug);
    synced++;
  }
  return { synced };
}

function ingestSkillFile(db, skillFile, fallbackSlug) {
  const raw = fs.readFileSync(skillFile, 'utf8');
  const { meta, body } = parseSkillMarkdown(raw, fallbackSlug);
  const slug = slugifySkillName(meta.name || fallbackSlug);
  const tokEst = estimateTextTokens(body);
  const existing = db.prepare('SELECT id, enabled, auto_load, triggers_json FROM skills WHERE slug = ?').get(slug);
  // Preserve user-configured triggers if SKILL.md doesn't declare any
  let triggers = Array.isArray(meta.triggers) ? meta.triggers : [];
  if (!triggers.length && existing?.triggers_json) {
    try { const prevT = JSON.parse(existing.triggers_json); if (Array.isArray(prevT) && prevT.length) triggers = prevT; } catch (_) {}
  }
  if (existing) {
    db.prepare(`UPDATE skills SET name=?, description=?, version=?, triggers_json=?, tags_json=?, instructions=?, file_path=?, token_estimate=?, updated_at=datetime('now') WHERE id=?`)
      .run(meta.name || slug, meta.description || '', meta.version || '1.0.0', JSON.stringify(triggers), JSON.stringify(meta.tags || []), body, skillFile, tokEst, existing.id);
  } else {
    db.prepare(`INSERT INTO skills (id, slug, name, description, version, triggers_json, tags_json, instructions, file_path, scope, enabled, auto_load, token_estimate) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'global', 1, 1, ?)`)
      .run(crypto.randomUUID(), slug, meta.name || slug, meta.description || '', meta.version || '1.0.0', JSON.stringify(triggers), JSON.stringify(meta.tags || []), body, skillFile, tokEst);
  }
}

function formatRow(r) {
  if (!r) return null;
  let triggers = [], tags = [];
  try { triggers = JSON.parse(r.triggers_json || '[]'); } catch (_) {}
  try { tags = JSON.parse(r.tags_json || '[]'); } catch (_) {}
  const bundled_files = listSkillBundleFiles(r.file_path);
  return { ...r, triggers, tags, bundled_files, skill_dir: r.file_path ? path.dirname(r.file_path) : '', enabled: Boolean(r.enabled), auto_load: Boolean(r.auto_load) };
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

function saveSkill({ id = null, name, description = '', version = '1.0.0', triggers = [], tags = [], instructions = '', enabled = true, auto_load = true, scope = 'global', projectId = null, filePath = null }) {
  ensureDirectories();
  const db = getDb();
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('Skill name is required');
  const slug = slugifySkillName(cleanName);
  const tArr = (Array.isArray(triggers) ? triggers : String(triggers || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
  const gArr = (Array.isArray(tags) ? tags : String(tags || '').split(',')).map((t) => String(t).trim()).filter(Boolean);
  const skillFile = filePath || path.join(PATHS.skills, slug, 'SKILL.md');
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

/**
 * Full-package ZIP skill importer:
 * Preserves SKILL.md AND all bundled scripts/, resources/, references/, images, etc.
 * Never imports references/*.md as bogus standalone skills!
 */
function importSkillFromUpload(file) {
  ensureDirectories();
  const ext = path.extname(file.originalname || '').toLowerCase();
  const imported = [];
  if (ext === '.zip') {
    const zip = new AdmZip(file.path);
    const entries = zip.getEntries();
    // Locate SKILL.md entries (ignore macOS junk)
    const skillMdEntries = entries.filter((e) => !e.isDirectory && /(^|\/)SKILL\.md$/i.test(e.entryName.replace(/\\/g, '/')) && !e.entryName.includes('__MACOSX'));

    if (skillMdEntries.length) {
      for (const sm of skillMdEntries) {
        const normSm = sm.entryName.replace(/\\/g, '/');
        const prefix = normSm.includes('/') ? normSm.slice(0, normSm.lastIndexOf('/') + 1) : '';
        const raw = sm.getData().toString('utf8');
        const folderHint = prefix ? prefix.replace(/\/$/, '').split('/').pop() : path.basename(file.originalname || 'skill.zip', '.zip');
        const { meta, body } = parseSkillMarkdown(raw, folderHint);
        const slug = slugifySkillName(meta.name || folderHint);
        const destRoot = path.resolve(PATHS.skills, slug);
        fs.mkdirSync(destRoot, { recursive: true });

        for (const e of entries) {
          if (e.isDirectory || e.entryName.includes('__MACOSX')) continue;
          const ne = e.entryName.replace(/\\/g, '/');
          if (prefix && !ne.startsWith(prefix)) continue;
          const rel = prefix ? ne.slice(prefix.length) : ne;
          if (!rel || rel.includes('..') || path.isAbsolute(rel)) continue;
          const outPath = path.resolve(destRoot, rel);
          if (!outPath.startsWith(destRoot + path.sep) && outPath !== destRoot) continue;
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, e.getData());
        }
        const skillFile = path.join(destRoot, 'SKILL.md');
        // Keep original SKILL.md intact on disk (preserves multiline YAML + exact wording!) and index in SQLite
        ingestSkillFile(getDb(), skillFile, slug);
        imported.push(getSkillByIdOrSlug(slug));
      }
    } else {
      // Fallback: standalone .md skill zip without SKILL.md
      for (const entry of entries) {
        if (entry.isDirectory || !entry.entryName.toLowerCase().endsWith('.md') || entry.entryName.includes('__MACOSX')) continue;
        const raw = entry.getData().toString('utf8');
        const fallback = path.basename(entry.entryName, '.md');
        const { meta, body } = parseSkillMarkdown(raw, fallback);
        imported.push(saveSkill({ name: meta.name, description: meta.description, version: meta.version, triggers: meta.triggers, tags: meta.tags, instructions: body }));
      }
    }
  } else {
    const raw = fs.readFileSync(file.path, 'utf8');
    const { meta, body } = parseSkillMarkdown(raw, path.basename(file.originalname || 'skill.md', ext));
    imported.push(saveSkill({ name: meta.name, description: meta.description, version: meta.version, triggers: meta.triggers, tags: meta.tags, instructions: body }));
  }
  try { fs.unlinkSync(file.path); } catch (_) {}
  return imported;
}

function shouldAutoLoadSkill(s, qLower, forcedSet) {
  const slugL = s.slug.toLowerCase();
  if (forcedSet.has(slugL) || forcedSet.has(s.id.toLowerCase())) return true;
  if (qLower.includes(`/${slugL}`) || qLower.includes(slugL)) return true;
  if (!s.auto_load) return false;
  if (s.name && qLower.includes(s.name.toLowerCase())) return true;
  // Explicit triggers
  if ((s.triggers || []).some((t) => t && qLower.includes(String(t).toLowerCase()))) return true;
  // Smart keyword matching from description/name when explicit triggers aren't declared
  if (!(s.triggers || []).length) {
    const kw = extractAutoKeywords({ name: s.name, slug: s.slug, description: s.description });
    let hits = 0;
    for (const k of kw) {
      const rx = new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
      if (rx.test(qLower)) {
        if (STRONG_TERMS.has(k)) return true;
        hits++;
        if (hits >= 2) return true;
      }
    }
  }
  return false;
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
    const hit = !lazy || shouldAutoLoadSkill(s, qLower, forcedSet);
    if (hit) loaded.push(s);
    else { catalog.push(s); tokensSaved += s.token_estimate || estimateTextTokens(s.instructions); }
  }
  const bump = getDb().prepare('UPDATE skills SET load_count = load_count + 1 WHERE id = ?');
  for (const s of loaded) bump.run(s.id);
  const parts = [];
  if (catalog.length) {
    parts.push('## Available Skills Catalog (Lazy Loaded)\nCall `load_skill` with the slug if relevant to the user\'s request:\n' + catalog.map((s) => `- \`${s.slug}\`: ${s.description}`).join('\n'));
  }
  if (loaded.length) {
    parts.push('## Active Loaded Skills (FOLLOW STRICTLY AS PER SKILL)\n' + loaded.map(formatLoadedSkill).join('\n\n'));
  }
  return { text: parts.join('\n\n'), loaded, catalogCount: catalog.length, tokensSaved };
}

module.exports = {
  syncSkillsFromDisk, listSkills, getSkillByIdOrSlug, saveSkill,
  toggleSkill, deleteSkill, importSkillFromUpload, buildSkillContextBlock,
  formatLoadedSkill, listSkillBundleFiles,
};
