'use strict';

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');
const { PATHS, ensureDirectories } = require('../config');
const { resolveSafePath, toSafeRelPath, sanitizeFilename } = require('../utils/security');

const IGNORE_NAMES = new Set(['node_modules', '.git', '.npm-cache', '__pycache__', '.DS_Store']);
const BINARY_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.ico','.bmp','.svg','.pdf','.zip','.tar','.gz','.7z','.rar','.mp3','.wav','.ogg','.mp4','.webm','.mov','.woff','.woff2','.ttf','.eot','.exe','.dll','.db','.sqlite','.pptx','.docx','.xlsx']);
const IMAGE_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.webp','.bmp','.svg','.ico']);

function getProjectRoot(projectRootRel = '.') {
  ensureDirectories();
  return resolveSafePath(PATHS.workspace, projectRootRel || '.');
}

function listDirectoryTree(relDir = '', { maxDepth = 4, projectRootRel = '.' } = {}) {
  const root = getProjectRoot(projectRootRel);
  const start = resolveSafePath(root, relDir);
  if (!fs.existsSync(start)) return [];
  function walk(dir, depth) {
    if (depth > maxDepth) return [];
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
    entries.sort((a, b) => (a.isDirectory() && !b.isDirectory() ? -1 : !a.isDirectory() && b.isDirectory() ? 1 : a.name.localeCompare(b.name)));
    const out = [];
    for (const e of entries) {
      if (IGNORE_NAMES.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = toSafeRelPath(root, full);
      if (e.isDirectory()) out.push({ name: e.name, path: rel, type: 'dir', children: walk(full, depth + 1) });
      else {
        let size = 0, mtime = '';
        try { const st = fs.statSync(full); size = st.size; mtime = st.mtime.toISOString(); } catch (_) {}
        const ext = path.extname(e.name).toLowerCase();
        out.push({ name: e.name, path: rel, type: 'file', ext, size, mtime, isImage: IMAGE_EXTS.has(ext), isBinary: BINARY_EXTS.has(ext) });
      }
    }
    return out;
  }
  return walk(start, 0);
}

function readFileContent(relPath, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const abs = resolveSafePath(root, relPath);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${relPath}`);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`Path is a directory: ${relPath}`);
  const ext = path.extname(abs).toLowerCase();
  if ((IMAGE_EXTS.has(ext) && ext !== '.svg') || ext === '.pdf' || (BINARY_EXTS.has(ext) && ext !== '.svg')) {
    return { path: toSafeRelPath(root, abs), name: path.basename(abs), ext, size: st.size, isImage: IMAGE_EXTS.has(ext), isPdf: ext === '.pdf', isBinary: true, content: null, mtime: st.mtime.toISOString() };
  }
  return { path: toSafeRelPath(root, abs), name: path.basename(abs), ext, size: st.size, isImage: ext === '.svg', isBinary: false, content: fs.readFileSync(abs, 'utf8'), mtime: st.mtime.toISOString() };
}

function writeFileContent(relPath, content, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const abs = resolveSafePath(root, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content ?? '', 'utf8');
  const st = fs.statSync(abs);
  return { path: toSafeRelPath(root, abs), size: st.size, mtime: st.mtime.toISOString() };
}

function editFileContent(relPath, target, replacement, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const abs = resolveSafePath(root, relPath);
  if (!fs.existsSync(abs)) throw new Error(`File not found: ${relPath}`);
  const cur = fs.readFileSync(abs, 'utf8');
  if (!cur.includes(target)) throw new Error(`Target snippet not found in ${relPath}. Read the file first and copy exact text.`);
  const next = cur.replace(target, replacement);
  fs.writeFileSync(abs, next, 'utf8');
  return { path: toSafeRelPath(root, abs), bytesBefore: Buffer.byteLength(cur, 'utf8'), bytesAfter: Buffer.byteLength(next, 'utf8') };
}

function createFolder(relPath, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const abs = resolveSafePath(root, relPath);
  fs.mkdirSync(abs, { recursive: true });
  return { path: toSafeRelPath(root, abs) };
}

function renameEntry(oldRel, newRel, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const absOld = resolveSafePath(root, oldRel);
  const absNew = resolveSafePath(root, newRel);
  if (!fs.existsSync(absOld)) throw new Error(`Not found: ${oldRel}`);
  fs.mkdirSync(path.dirname(absNew), { recursive: true });
  fs.renameSync(absOld, absNew);
  return { oldPath: toSafeRelPath(root, absOld), newPath: toSafeRelPath(root, absNew) };
}

function deleteEntry(relPath, projectRootRel = '.') {
  const root = getProjectRoot(projectRootRel);
  const abs = resolveSafePath(root, relPath);
  if (abs === root) throw new Error('Cannot delete workspace root');
  if (!fs.existsSync(abs)) throw new Error(`Not found: ${relPath}`);
  fs.rmSync(abs, { recursive: true, force: true });
  return { deleted: true, path: relPath };
}

function searchWorkspace(query, { maxResults = 60, projectRootRel = '.' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const root = getProjectRoot(projectRootRel);
  const results = [];
  function scan(dir) {
    if (results.length >= maxResults) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (results.length >= maxResults || IGNORE_NAMES.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = toSafeRelPath(root, full);
      if (e.isDirectory()) scan(full);
      else {
        if (e.name.toLowerCase().includes(q)) results.push({ path: rel, line: 0, text: `(filename) ${e.name}`, type: 'file' });
        if (BINARY_EXTS.has(path.extname(e.name).toLowerCase())) continue;
        try {
          if (fs.statSync(full).size > 1024 * 1024) continue;
          const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            if (lines[i].toLowerCase().includes(q)) {
              results.push({ path: rel, line: i + 1, text: lines[i].trim().slice(0, 180), type: 'content' });
              if (results.length >= maxResults) return;
            }
          }
        } catch (_) {}
      }
    }
  }
  scan(root);
  return results;
}

function saveUploadedFiles(files, targetDirRel = '', { extractZip = false, projectRootRel = '.' } = {}) {
  const root = getProjectRoot(projectRootRel);
  const destDir = resolveSafePath(root, targetDirRel);
  fs.mkdirSync(destDir, { recursive: true });
  const saved = [];
  for (const file of files) {
    const cleanName = sanitizeFilename(file.originalname || 'upload');
    if (extractZip && path.extname(cleanName).toLowerCase() === '.zip') {
      const zip = new AdmZip(file.path);
      for (const entry of zip.getEntries()) {
        if (entry.isDirectory) continue;
        const entryRel = entry.entryName.replace(/\\/g, '/').replace(/^\/+/, '');
        if (entryRel.includes('..')) continue;
        const abs = resolveSafePath(destDir, entryRel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, entry.getData());
        saved.push({ name: path.basename(abs), path: toSafeRelPath(root, abs), size: entry.header.size, extracted: true });
      }
      try { fs.unlinkSync(file.path); } catch (_) {}
    } else {
      const abs = resolveSafePath(destDir, cleanName);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.renameSync(file.path, abs);
      saved.push({ name: cleanName, path: toSafeRelPath(root, abs), size: file.size, mime: file.mimetype });
    }
  }
  return saved;
}

module.exports = {
  getProjectRoot, listDirectoryTree, readFileContent, writeFileContent, editFileContent,
  createFolder, renameEntry, deleteEntry, searchWorkspace, saveUploadedFiles,
  getAbsoluteFilePath: (rel, rootRel = '.') => resolveSafePath(getProjectRoot(rootRel), rel),
};
