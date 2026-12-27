'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const workspaceService = require('./workspaceService');
const memoryService = require('./memoryService');
const skillService = require('./skillService');
const { getDb, getSetting } = require('../db');
const { smartTruncate } = require('../utils/tokens');

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const READ_ONLY_TOOLS = new Set(['read_file','list_dir','search_files','memory_recall','load_skill','update_task_plan','update_focus','create_artifact','web_fetch']);
const PARALLEL_SAFE_TOOLS = new Set(['read_file','list_dir','search_files','memory_recall','load_skill','web_fetch']);

function getToolDefinitions({ mode = 'agent', allowTerminal = true } = {}) {
  const all = [
    { name: 'list_dir', description: 'List files and directories inside the workspace.', parameters: { type: 'object', properties: { path: { type: 'string' }, depth: { type: 'integer' } } } },
    { name: 'read_file', description: 'Read a text file (with line numbers) OR visually view an image file (.png, .jpg, .jpeg, .webp, .gif, .bmp) from the workspace when Image/Vision is enabled.', parameters: { type: 'object', properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['path'] } },
    { name: 'write_file', description: 'Create or overwrite a file in the workspace.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
    { name: 'edit_file', description: 'Targeted search-and-replace edit in an existing workspace file.', parameters: { type: 'object', properties: { path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } }, required: ['path', 'target', 'replacement'] } },
    { name: 'delete_file', description: 'Delete a file or directory from the workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
    { name: 'search_files', description: 'Search filenames and file contents across the workspace.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'run_command', description: 'Run a shell command inside the workspace (bash on Linux, PowerShell on Windows).', parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'integer' } }, required: ['command'] } },
    { name: 'memory_save', description: 'Save an enduring fact, preference, architecture decision, or bugfix to cross-model memory.', parameters: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' }, category: { type: 'string', enum: ['preference','fact','architecture','rule','bugfix'] }, scope: { type: 'string', enum: ['global','project'] }, pinned: { type: 'boolean' } }, required: ['title', 'content'] } },
    { name: 'memory_recall', description: 'Search persistent cross-model memories in SQLite.', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'load_skill', description: 'Load full SKILL.md instructions from the Available Skills Catalog.', parameters: { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'] } },
    { name: 'update_focus', description: 'Update the short live status phrase (3-8 words) shown above chat while you work, e.g. "Inspecting uploaded question images".', parameters: { type: 'object', properties: { focus: { type: 'string' } }, required: ['focus'] } },
    { name: 'update_task_plan', description: 'Update the live visible step checklist for this task (3-8 short imperative steps). Always send the full ordered list.', parameters: { type: 'object', properties: { title: { type: 'string' }, steps: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, status: { type: 'string', enum: ['pending','in_progress','done','skipped','failed'] } }, required: ['title', 'status'] } } }, required: ['steps'] } },
    { name: 'create_artifact', description: 'Save a markdown report, design doc, or code artifact.', parameters: { type: 'object', properties: { title: { type: 'string' }, kind: { type: 'string', enum: ['markdown','code','report','diff'] }, content: { type: 'string' }, language: { type: 'string' } }, required: ['title', 'content'] } },
    { name: 'web_fetch', description: 'Fetch plain text from a public HTTP(S) URL.', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  ];
  if (mode === 'ask') return all.filter((t) => ['memory_recall','load_skill','read_file','search_files','list_dir','update_focus'].includes(t.name));
  if (mode === 'plan') return all.filter((t) => READ_ONLY_TOOLS.has(t.name));
  return all.filter((t) => (allowTerminal ? true : t.name !== 'run_command'));
}

const TOOL_SCHEMA_MAP = new Map(getToolDefinitions({ mode: 'agent', allowTerminal: true }).map((t) => [t.name, t.parameters]));

function validateToolArgs(toolName, args, parseError = null) {
  if (parseError) return `Invalid tool call JSON for ${toolName}: ${parseError}. Retry with valid JSON matching the schema.`;
  const schema = TOOL_SCHEMA_MAP.get(toolName);
  if (!schema) return null;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return `Arguments for ${toolName} must be a JSON object.`;
  }
  const missing = (schema.required || []).filter((k) => args[k] === undefined || args[k] === null || (typeof args[k] === 'string' && args[k].trim() === '' && k !== 'replacement' && k !== 'content'));
  if (missing.length) {
    return `Missing required parameter(s) for ${toolName}: ${missing.join(', ')}. Retry with valid parameters.`;
  }
  return null;
}

function runShellCommand(command, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' ? 'powershell.exe' : (fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
    exec(command, { cwd, shell, timeout: Math.min(300000, Math.max(2000, timeoutMs)), maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const out = [stdout, stderr].filter(Boolean).join('\n').trim();
      resolve({ ok: !error, exitCode: error ? (error.code ?? 1) : 0, output: out || (error ? error.message : '(no output)') });
    });
  });
}

async function executeToolCall({ toolName, args = {}, parseError = null, context }) {
  const start = Date.now();
  const charLimit = Number(getSetting('optimizer.tool_output_char_limit', '10000')) || 10000;
  const { conversationId, projectId, projectRootRel = '.', modelId = '', visionEnabled = true, emit = () => {} } = context;
  const rootDir = workspaceService.getProjectRoot(projectRootRel);
  try {
    const validationErr = validateToolArgs(toolName, args, parseError);
    if (validationErr) throw new Error(validationErr);
    let result = '', changedFiles = [], imageAttachments = [];
    switch (toolName) {
      case 'list_dir': {
        const tree = workspaceService.listDirectoryTree(args.path || '', { maxDepth: Math.min(4, args.depth || 2), projectRootRel });
        const flat = [];
        const walk = (nodes, ind = '') => { for (const n of nodes) { flat.push(`${ind}${n.type === 'dir' ? '📁 ' : '📄 '}${n.path}${n.type === 'file' ? ` (${n.size}B)` : ''}`); if (n.children?.length) walk(n.children, ind + '  '); } };
        walk(tree);
        result = flat.length ? flat.join('\n') : '(empty directory)';
        break;
      }
      case 'read_file': {
        const f = workspaceService.readFileContent(args.path, projectRootRel);
        const ext = (f.ext || path.extname(f.path || '')).toLowerCase();
        if (MIME_BY_EXT[ext]) {
          if (!visionEnabled) {
            result = `Image file: ${f.path} (${f.size} bytes, ${MIME_BY_EXT[ext]}). Image/Vision toggle is currently OFF — ask the user to turn ON the 👁 Image toggle in the chat bar so you can view it.`;
          } else {
            const absPath = workspaceService.getAbsoluteFilePath(f.path, projectRootRel);
            const buf = fs.readFileSync(absPath);
            if (buf.length > 15 * 1024 * 1024) {
              throw new Error(`Image ${f.path} is too large (${Math.round(buf.length / 1024 / 1024)} MB). Resize or compress it under 15 MB first.`);
            }
            const mimeType = MIME_BY_EXT[ext];
            imageAttachments.push({
              kind: 'image',
              filename: f.name || path.basename(f.path),
              mime_type: mimeType,
              size_bytes: buf.length,
              storage_path: absPath,
              workspace_rel_path: f.path,
            });
            emit('image_viewed', { path: f.path, size: buf.length, mimeType });
            result = `Image loaded visually for your inspection: ${f.path} (${buf.length.toLocaleString()} bytes, ${mimeType}). The image is attached in the next visual message — inspect it carefully and answer/transcribe directly.`;
          }
        } else if (f.isBinary) {
          result = `Binary file: ${f.path} (${f.size} bytes, ${f.ext})`;
        } else {
          const lines = String(f.content || '').split(/\r?\n/);
          const s = Math.max(1, Number(args.start_line) || 1);
          const e = Math.min(lines.length, Number(args.end_line) || lines.length);
          result = `File: ${f.path} (lines ${s}-${e} of ${lines.length})\n` + lines.slice(s - 1, e).map((l, i) => `${s + i}: ${l}`).join('\n');
        }
        break;
      }
      case 'write_file': {
        const w = workspaceService.writeFileContent(args.path, args.content ?? '', projectRootRel);
        changedFiles.push(w.path); emit('file_changed', { path: w.path, action: 'write' });
        result = `Wrote ${w.path} (${w.size} bytes).`;
        break;
      }
      case 'edit_file': {
        const e = workspaceService.editFileContent(args.path, args.target ?? '', args.replacement ?? '', projectRootRel);
        changedFiles.push(e.path); emit('file_changed', { path: e.path, action: 'edit' });
        result = `Edited ${e.path} (${e.bytesBefore} -> ${e.bytesAfter} bytes).`;
        break;
      }
      case 'delete_file': {
        const d = workspaceService.deleteEntry(args.path, projectRootRel);
        changedFiles.push(args.path); emit('file_changed', { path: args.path, action: 'delete' });
        result = `Deleted ${d.path}.`;
        break;
      }
      case 'search_files': {
        const hits = workspaceService.searchWorkspace(args.query, { maxResults: 50, projectRootRel });
        result = hits.length ? hits.map((h) => `${h.path}${h.line ? `:${h.line}` : ''}  ${h.text}`).join('\n') : `No matches for "${args.query}".`;
        break;
      }
      case 'run_command': {
        if (getSetting('agent.allow_terminal_tools', 'true') !== 'true') throw new Error('Terminal tool disabled in Settings.');
        const r = await runShellCommand(args.command, rootDir, args.timeout_ms || 60000);
        emit('terminal_log', { command: args.command, output: smartTruncate(r.output, 2000), exitCode: r.exitCode });
        result = `Exit code: ${r.exitCode}\n${r.output}`;
        break;
      }
      case 'memory_save': {
        const mem = memoryService.createMemory({ scope: args.scope || 'global', projectId, category: args.category || 'fact', title: args.title, content: args.content, pinned: Boolean(args.pinned), sourceConversationId: conversationId, sourceModel: modelId });
        emit('memory_saved', mem);
        result = `Saved memory "${mem.title}" (${mem.scope}/${mem.category}).`;
        break;
      }
      case 'memory_recall': {
        const mems = memoryService.listMemories({ projectId, search: args.query, enabledOnly: true }).slice(0, 12);
        result = mems.length ? mems.map((m) => `- [${m.scope}:${m.category}] **${m.title}**: ${m.content}`).join('\n') : `No memories matched "${args.query}".`;
        break;
      }
      case 'load_skill': {
        let s = skillService.getSkillByIdOrSlug(args.slug);
        if (!s) {
          skillService.syncSkillsFromDisk();
          s = skillService.getSkillByIdOrSlug(args.slug);
        }
        if (!s) throw new Error(`Skill "${args.slug}" not found. Available: ${skillService.listSkills({ enabledOnly: true }).map((x) => x.slug).join(', ')}`);
        result = `# Skill Loaded — Follow Strictly\n\n${skillService.formatLoadedSkill(s)}`;
        break;
      }
      case 'update_focus': {
        const focus = String(args.focus || '').trim().replace(/\s+/g, ' ').slice(0, 90);
        if (!focus) throw new Error('focus must be a short non-empty phrase.');
        emit('focus_update', { focus });
        result = `Focus updated: "${focus}"`;
        break;
      }
      case 'update_task_plan': {
        const db = getDb();
        const existing = db.prepare('SELECT id FROM task_plans WHERE conversation_id = ?').get(conversationId);
        const title = args.title || 'Task Checklist';
        const steps = Array.isArray(args.steps) ? args.steps : [];
        if (existing) db.prepare("UPDATE task_plans SET title=?, steps_json=?, updated_at=datetime('now') WHERE id=?").run(title, JSON.stringify(steps), existing.id);
        else db.prepare('INSERT INTO task_plans (id, conversation_id, title, steps_json) VALUES (?, ?, ?, ?)').run(crypto.randomUUID(), conversationId, title, JSON.stringify(steps));
        emit('plan_update', { title, steps });
        result = `Task plan updated (${steps.length} steps).`;
        break;
      }
      case 'create_artifact': {
        const art = { id: crypto.randomUUID(), conversation_id: conversationId, project_id: projectId, title: args.title || 'Artifact', kind: args.kind || 'markdown', content: args.content || '', language: args.language || 'markdown' };
        getDb().prepare('INSERT INTO artifacts (id, conversation_id, project_id, title, kind, content, language) VALUES (?, ?, ?, ?, ?, ?, ?)').run(art.id, art.conversation_id, art.project_id, art.title, art.kind, art.content, art.language);
        emit('artifact', art);
        result = `Created artifact "${art.title}".`;
        break;
      }
      case 'web_fetch': {
        const url = String(args.url || '').trim();
        if (!/^https?:\/\//i.test(url)) throw new Error('Only HTTP/HTTPS URLs supported.');
        const res = await fetch(url, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'AetherIDE/2.0' } });
        const raw = await res.text();
        result = `HTTP ${res.status} from ${url}:\n${raw.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()}`;
        break;
      }
      default: throw new Error(`Unknown tool: ${toolName}`);
    }
    const truncated = smartTruncate(result, charLimit);
    return { status: 'success', result: truncated, durationMs: Date.now() - start, changedFiles, imageAttachments, savedChars: Math.max(0, result.length - truncated.length) };
  } catch (err) {
    return { status: 'error', result: `Error in ${toolName}: ${err.message}`, durationMs: Date.now() - start, changedFiles: [], imageAttachments: [], savedChars: 0 };
  }
}

function parseFallbackXmlToolCalls(text) {
  if (!text || !text.includes('<tool_call>')) return [];
  const calls = [];
  const rx = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let m;
  while ((m = rx.exec(text)) !== null) {
    const raw = m[1].trim();
    try {
      const p = JSON.parse(raw);
      if (p.name) calls.push({ id: `xml_${Date.now()}_${calls.length}`, name: p.name, arguments: p.arguments || p.args || {} });
    } catch (err) {
      calls.push({ id: `xml_${Date.now()}_${calls.length}`, name: 'unknown_tool', arguments: {}, _parseError: `Malformed <tool_call> JSON (${err.message}): ${raw.slice(0, 140)}` });
    }
  }
  return calls;
}

module.exports = { getToolDefinitions, executeToolCall, parseFallbackXmlToolCalls, PARALLEL_SAFE_TOOLS, validateToolArgs };
