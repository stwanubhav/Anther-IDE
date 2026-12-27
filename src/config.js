'use strict';

const path = require('path');
const fs = require('fs');

const ROOT_DIR = path.resolve(__dirname, '..');

const PATHS = {
  root: ROOT_DIR,
  data: path.join(ROOT_DIR, 'data'),
  db: path.join(ROOT_DIR, 'data', 'aether.db'),
  backups: path.join(ROOT_DIR, 'data', 'backups'),
  secretFile: path.join(ROOT_DIR, 'data', '.secret'),
  migratedProvider: path.join(ROOT_DIR, 'data', 'migrated-provider.json'),
  workspace: path.join(ROOT_DIR, 'workspace'),
  uploads: path.join(ROOT_DIR, 'uploads'),
  skills: path.join(ROOT_DIR, 'skills'),
  logs: path.join(ROOT_DIR, 'logs'),
  bin: path.join(ROOT_DIR, 'bin'),
  public: path.join(ROOT_DIR, 'public'),
  nodeModules: path.join(ROOT_DIR, 'node_modules'),
};

function ensureDirectories() {
  for (const key of ['data', 'backups', 'workspace', 'uploads', 'skills', 'logs', 'bin']) {
    fs.mkdirSync(PATHS[key], { recursive: true });
  }
}

module.exports = {
  ROOT_DIR,
  PATHS,
  ensureDirectories,
  PORT: Number(process.env.PORT) || 3000,
  HOST: process.env.HOST || '0.0.0.0',
  MAX_UPLOAD_SIZE: 100 * 1024 * 1024, // 100 MB per file
  MAX_AGENT_STEPS: 25,
  DEFAULT_TOOL_OUTPUT_CHAR_LIMIT: 10000,
};
