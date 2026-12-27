'use strict';

const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirectories } = require('./config');
const { hashPassword, encryptSecret } = require('./utils/security');

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;
  ensureDirectories();
  const db = new DatabaseSync(PATHS.db);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA synchronous = NORMAL;');
  initSchema(db);
  seedDefaults(db);
  importMigratedProviders(db);
  dbInstance = db;
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token TEXT PRIMARY KEY,
      label TEXT DEFAULT 'web',
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'openai',
      base_url TEXT NOT NULL,
      api_key_enc TEXT DEFAULT '',
      custom_headers_json TEXT DEFAULT '{}',
      default_model TEXT DEFAULT '',
      supports_vision INTEGER DEFAULT 1,
      supports_reasoning INTEGER DEFAULT 1,
      supports_tools INTEGER DEFAULT 1,
      enabled INTEGER DEFAULT 1,
      is_default INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS models_cache (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      context_window INTEGER DEFAULT 128000,
      supports_vision INTEGER DEFAULT 1,
      supports_reasoning INTEGER DEFAULT 0,
      supports_tools INTEGER DEFAULT 1,
      input_price_per_1m REAL DEFAULT 0,
      output_price_per_1m REAL DEFAULT 0,
      is_custom INTEGER DEFAULT 0,
      fetched_at TEXT DEFAULT (datetime('now')),
      UNIQUE(provider_id, model_id),
      FOREIGN KEY (provider_id) REFERENCES providers(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_rel_path TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      last_opened_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT NOT NULL DEFAULT 'New Conversation',
      provider_id TEXT,
      model_id TEXT,
      mode TEXT DEFAULT 'agent',
      vision_enabled INTEGER DEFAULT 1,
      reasoning_enabled INTEGER DEFAULT 1,
      reasoning_effort TEXT DEFAULT 'medium',
      auto_approve_tools INTEGER DEFAULT 1,
      status TEXT DEFAULT 'idle', -- idle | running | error
      active_task_id TEXT DEFAULT '',
      system_prompt_override TEXT DEFAULT '',
      rolling_summary TEXT DEFAULT '',
      summary_up_to_message_id TEXT DEFAULT '',
      total_prompt_tokens INTEGER DEFAULT 0,
      total_completion_tokens INTEGER DEFAULT 0,
      total_reasoning_tokens INTEGER DEFAULT 0,
      total_cached_tokens INTEGER DEFAULT 0,
      total_cost_usd REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT DEFAULT '',
      reasoning_content TEXT DEFAULT '',
      provider_id TEXT,
      model_id TEXT,
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      cached_tokens INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      is_compacted INTEGER DEFAULT 0,
      metadata_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS message_attachments (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'image',
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size_bytes INTEGER DEFAULT 0,
      storage_path TEXT NOT NULL,
      workspace_rel_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS tool_calls (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      tool_call_id TEXT DEFAULT '',
      tool_name TEXT NOT NULL,
      arguments_json TEXT DEFAULT '{}',
      result_text TEXT DEFAULT '',
      status TEXT DEFAULT 'pending',
      duration_ms INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
      FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'global',
      project_id TEXT,
      category TEXT NOT NULL DEFAULT 'fact',
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      keywords TEXT DEFAULT '',
      pinned INTEGER DEFAULT 0,
      enabled INTEGER DEFAULT 1,
      importance INTEGER DEFAULT 3,
      source_conversation_id TEXT DEFAULT '',
      source_model TEXT DEFAULT '',
      token_estimate INTEGER DEFAULT 0,
      hit_count INTEGER DEFAULT 0,
      last_used_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      version TEXT DEFAULT '1.0.0',
      triggers_json TEXT DEFAULT '[]',
      tags_json TEXT DEFAULT '[]',
      instructions TEXT NOT NULL,
      file_path TEXT DEFAULT '',
      scope TEXT DEFAULT 'global',
      project_id TEXT,
      enabled INTEGER DEFAULT 1,
      auto_load INTEGER DEFAULT 1,
      token_estimate INTEGER DEFAULT 0,
      load_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS token_usage (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      message_id TEXT,
      provider_id TEXT,
      provider_name TEXT DEFAULT '',
      model_id TEXT,
      operation TEXT DEFAULT 'chat',
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0,
      cached_tokens INTEGER DEFAULT 0,
      total_tokens INTEGER DEFAULT 0,
      estimated_cost_usd REAL DEFAULT 0,
      saved_tokens_estimate INTEGER DEFAULT 0,
      is_estimated INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      tool_calls_count INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS task_plans (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      title TEXT DEFAULT 'Current Plan',
      steps_json TEXT DEFAULT '[]',
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      project_id TEXT,
      title TEXT NOT NULL,
      kind TEXT DEFAULT 'markdown',
      content TEXT NOT NULL,
      language TEXT DEFAULT 'markdown',
      file_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS supervisor_config (
      id TEXT PRIMARY KEY,
      enabled INTEGER DEFAULT 0,
      provider_type TEXT DEFAULT 'openai',
      base_url TEXT DEFAULT 'https://api.openai.com/v1',
      api_key_enc TEXT DEFAULT '',
      model_id TEXT DEFAULT '',
      custom_headers_json TEXT DEFAULT '{}',
      task_goal TEXT DEFAULT '',
      expected_output_pattern TEXT DEFAULT '',
      require_output_file INTEGER DEFAULT 1,
      auto_answer_questions INTEGER DEFAULT 1,
      max_rounds INTEGER DEFAULT 15,
      system_prompt TEXT DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS supervisor_logs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      round INTEGER DEFAULT 1,
      decision TEXT NOT NULL, -- CONTINUE | ANSWER_QUESTION | DONE | ERROR | MAX_ROUNDS
      reason TEXT DEFAULT '',
      worker_output_preview TEXT DEFAULT '',
      forwarded_reply TEXT DEFAULT '',
      files_found_json TEXT DEFAULT '[]',
      model_id TEXT DEFAULT '',
      latency_ms INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS response_cache (
      cache_key TEXT PRIMARY KEY,
      provider_id TEXT DEFAULT '',
      model_id TEXT DEFAULT '',
      operation TEXT DEFAULT 'ask',
      prompt_preview TEXT DEFAULT '',
      response_text TEXT DEFAULT '',
      reasoning_text TEXT DEFAULT '',
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      saved_tokens INTEGER DEFAULT 0,
      hits INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      last_hit_at TEXT,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_msg ON tool_calls(message_id);
    CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, enabled, pinned);
    CREATE INDEX IF NOT EXISTS idx_token_usage_date ON token_usage(created_at);
    CREATE INDEX IF NOT EXISTS idx_supervisor_logs_conv ON supervisor_logs(conversation_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_response_cache_exp ON response_cache(expires_at);
  `);
  // Safe additive migration for existing DBs
  try { db.exec("ALTER TABLE supervisor_logs ADD COLUMN worker_output_preview TEXT DEFAULT ''"); } catch (_) {}
}

function seedDefaults(db) {
  const defaults = {
    'optimizer.auto_compact': 'true',
    'optimizer.compact_threshold_pct': '65',
    'optimizer.recent_messages_keep': '10',
    'optimizer.memory_token_budget': '700',
    'optimizer.tool_output_char_limit': '10000',
    'optimizer.lazy_skill_loading': 'true',
    'optimizer.auto_extract_memory': 'true',
    'optimizer.prompt_cache_hints': 'true',
    'optimizer.max_history_images': '4',
    'agent.max_steps': '25',
    'agent.default_mode': 'agent',
    'agent.auto_approve': 'true',
    'agent.allow_terminal_tools': 'true',
    'agent.retry_attempts': '4',
    'agent.default_system_prompt': '',
    'editor.font_size': '14',
    'editor.tab_size': '2',
    'editor.word_wrap': 'false',
    'security.require_auth': 'false',
    'tunnel.provider': 'localtunnel',
    'tunnel.subdomain': '',
  };
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(defaults)) ins.run(k, v);

  if (process.env.IDE_ACCESS_PASSWORD && process.env.IDE_ACCESS_PASSWORD.trim()) {
    if (!getSettingRaw(db, 'security.password_hash')) {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('security.password_hash', hashPassword(process.env.IDE_ACCESS_PASSWORD.trim()));
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('security.require_auth', 'true');
    }
  }

  if (!db.prepare('SELECT id FROM projects WHERE root_rel_path = ?').get('.')) {
    db.prepare('INSERT INTO projects (id, name, root_rel_path, description) VALUES (?, ?, ?, ?)').run(
      'default-workspace', 'workspace', '.', `Workspace directory inside ${PATHS.workspace}`
    );
  }

  // Ensure default singleton supervisor config row exists
  db.prepare(`
    INSERT OR IGNORE INTO supervisor_config (
      id, enabled, provider_type, base_url, model_id, task_goal, expected_output_pattern,
      require_output_file, auto_answer_questions, max_rounds
    ) VALUES ('default', 0, 'openai', 'https://api.openai.com/v1', '', '', '*.pptx', 1, 1, 15)
  `).run();

  // Seed starter README only if workspace is empty
  try {
    if (fs.readdirSync(PATHS.workspace).length === 0) {
      fs.writeFileSync(path.join(PATHS.workspace, 'README.md'), `# Welcome to Aether IDE v2.0\n\nAll files stay inside \`${PATHS.workspace}\`.\n\n- **24×7 Background Agent Tasks**: Closing or refreshing your browser NEVER stops a running task!\n- **Custom AI Providers**: Open **Providers** to add/edit endpoints, keys, and models.\n- **Image & Reasoning Toggles**: Toggle ON/OFF right inside the chat bar.\n- **Cross-Model Memory**: Saved in SQLite and shared across every model.\n- **Token Optimization**: Auto-compaction, lazy skills, image cap & smart tool truncation.\n`, 'utf8');
    }
  } catch (_) {}

  // Seed preset providers once
  if (db.prepare('SELECT COUNT(*) as cnt FROM providers').get().cnt === 0) {
    const insP = db.prepare(`INSERT INTO providers (id, name, type, base_url, api_key_enc, default_model, supports_vision, supports_reasoning, supports_tools, enabled, is_default) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insP.run('preset-openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1', '', 'anthropic/claude-sonnet-4', 1, 1, 1, 1, 1);
    insP.run('preset-openai', 'OpenAI Compatible', 'openai', 'https://api.openai.com/v1', '', 'gpt-4.1', 1, 1, 1, 1, 0);
    insP.run('preset-anthropic', 'Anthropic Claude', 'anthropic', 'https://api.anthropic.com', '', 'claude-sonnet-4-20250514', 1, 1, 1, 1, 0);
    insP.run('preset-gemini', 'Google Gemini', 'gemini', 'https://generativelanguage.googleapis.com/v1beta', '', 'gemini-2.5-flash', 1, 1, 1, 1, 0);
    insP.run('preset-deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/v1', '', 'deepseek-chat', 0, 1, 1, 1, 0);
    insP.run('preset-ollama', 'Ollama (Local)', 'ollama', 'http://127.0.0.1:11434', '', 'llama3.2', 1, 1, 1, 1, 0);

    const insM = db.prepare(`INSERT OR IGNORE INTO models_cache (id, provider_id, model_id, display_name, context_window, supports_vision, supports_reasoning, supports_tools, is_custom) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`);
    for (const [pid, mid, name, ctx, vis, reas, tools] of [
      ['preset-openrouter', 'anthropic/claude-sonnet-4', 'Claude Sonnet 4', 200000, 1, 1, 1],
      ['preset-openrouter', 'google/gemini-2.5-pro-preview', 'Gemini 2.5 Pro', 1000000, 1, 1, 1],
      ['preset-openrouter', 'openai/gpt-4.1', 'GPT-4.1', 128000, 1, 0, 1],
      ['preset-openai', 'gpt-4.1', 'GPT-4.1', 128000, 1, 0, 1],
      ['preset-openai', 'gpt-4o', 'GPT-4o', 128000, 1, 0, 1],
      ['preset-openai', 'o4-mini', 'o4-mini', 200000, 1, 1, 1],
      ['preset-anthropic', 'claude-sonnet-4-20250514', 'Claude Sonnet 4', 200000, 1, 1, 1],
      ['preset-gemini', 'gemini-2.5-flash', 'Gemini 2.5 Flash', 1000000, 1, 1, 1],
      ['preset-gemini', 'gemini-2.5-pro', 'Gemini 2.5 Pro', 1000000, 1, 1, 1],
      ['preset-deepseek', 'deepseek-chat', 'DeepSeek V3', 64000, 0, 0, 1],
      ['preset-deepseek', 'deepseek-reasoner', 'DeepSeek R1', 64000, 0, 1, 0],
      ['preset-ollama', 'llama3.2', 'Llama 3.2', 128000, 0, 0, 1],
    ]) insM.run(crypto.randomUUID(), pid, mid, name, ctx, vis, reas, tools);
  }

  if (db.prepare('SELECT COUNT(*) as cnt FROM memories').get().cnt === 0) {
    db.prepare(`INSERT INTO memories (id, scope, category, title, content, keywords, pinned, enabled, importance, source_model, token_estimate) VALUES (?, 'global', 'preference', ?, ?, ?, 1, 1, 5, 'system', ?)`).run(
      crypto.randomUUID(),
      'Autonomous 24x7 Verification',
      'Work thoroughly until the full task is complete. Prefer clean modular code, inspect files before editing, and verify every result before finishing.',
      'verify complete clean modular code task',
      28
    );
  }
}

/**
 * One-time automatic migration of any provider saved during VS Code/Kilo migration.
 * Encrypts the key into SQLite and immediately removes the plaintext JSON file.
 */
function importMigratedProviders(db) {
  if (!fs.existsSync(PATHS.migratedProvider)) return;
  try {
    const data = JSON.parse(fs.readFileSync(PATHS.migratedProvider, 'utf8'));
    const list = Array.isArray(data.providers) ? data.providers : [];
    for (const p of list) {
      if (!p.name || !p.base_url) continue;
      if (p.is_default) db.prepare('UPDATE providers SET is_default = 0').run();
      const pid = `migrated-${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
      db.prepare(`
        INSERT OR REPLACE INTO providers (
          id, name, type, base_url, api_key_enc, default_model,
          supports_vision, supports_reasoning, supports_tools, enabled, is_default
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1, 1, ?)
      `).run(pid, p.name, p.type || 'openai', p.base_url.replace(/\/+$/, ''), encryptSecret(p.api_key || ''), p.default_model || '', p.is_default ? 1 : 0);

      const insM = db.prepare(`
        INSERT OR REPLACE INTO models_cache (
          id, provider_id, model_id, display_name, context_window,
          supports_vision, supports_reasoning, supports_tools, is_custom
        ) VALUES (?, ?, ?, ?, 128000, ?, ?, ?, 1)
      `);
      for (const m of (p.models || [])) {
        insM.run(crypto.randomUUID(), pid, m.model_id, m.display_name || m.model_id, m.supports_vision ? 1 : 0, m.supports_reasoning ? 1 : 0, m.supports_tools === false ? 0 : 1);
      }
      console.log(`[Aether IDE] Migrated provider "${p.name}" with ${(p.models || []).length} models into encrypted SQLite DB.`);
    }
    fs.unlinkSync(PATHS.migratedProvider);
  } catch (err) {
    console.warn('[Aether IDE] Provider migration skipped:', err.message);
  }
}

function getSettingRaw(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function getSetting(key, fallback = '') {
  const val = getSettingRaw(getDb(), key);
  return val === null ? fallback : val;
}

function setSetting(key, value) {
  getDb().prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(key, String(value));
}

function getAllSettings() {
  const rows = getDb().prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) {
    if (r.key === 'security.password_hash') out['security.has_password'] = Boolean(r.value);
    else out[r.key] = r.value;
  }
  return out;
}

function createBackupFile() {
  ensureDirectories();
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(PATHS.backups, `aether-${ts}.db`);
  getDb().exec('PRAGMA wal_checkpoint(TRUNCATE);');
  fs.copyFileSync(PATHS.db, backupPath);
  return backupPath;
}

module.exports = { getDb, getSetting, setSetting, getAllSettings, createBackupFile };
