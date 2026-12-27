'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { PATHS, MAX_UPLOAD_SIZE } = require('../config');
const { getDb } = require('../db');
const ws = require('../services/workspaceService');

const router = express.Router();
const upload = multer({ dest: path.join(PATHS.uploads, 'tmp'), limits: { fileSize: MAX_UPLOAD_SIZE } });

function rootRel(projectId) {
  if (!projectId) return '.';
  const r = getDb().prepare('SELECT root_rel_path FROM projects WHERE id=?').get(projectId);
  return r ? r.root_rel_path : '.';
}

router.get('/projects', (_req, res) => res.json({ projects: getDb().prepare('SELECT * FROM projects ORDER BY last_opened_at DESC').all() }));
router.post('/projects', (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Name required' });
    const slug = name.toLowerCase().replace(/[^a-z0-9-_]+/g, '-').replace(/^-|-$/g, '') || 'project';
    ws.createFolder(slug, '.');
    getDb().prepare('INSERT OR IGNORE INTO projects (id, name, root_rel_path, description) VALUES (?, ?, ?, ?)').run(`proj-${crypto.randomUUID().slice(0, 8)}`, name, slug, String(req.body?.description || ''));
    res.json({ project: getDb().prepare('SELECT * FROM projects WHERE root_rel_path=?').get(slug) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.get('/tree', (req, res) => { try { res.json({ tree: ws.listDirectoryTree(req.query.dir || '', { maxDepth: Math.min(6, Number(req.query.depth) || 4), projectRootRel: rootRel(req.query.projectId) }) }); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/file', (req, res) => { try { res.json(ws.readFileContent(req.query.path, rootRel(req.query.projectId))); } catch (e) { res.status(404).json({ error: e.message }); } });
router.get('/raw', (req, res) => { try { const a = ws.getAbsoluteFilePath(req.query.path, rootRel(req.query.projectId)); if (!fs.existsSync(a)) return res.status(404).send('Not found'); res.sendFile(a); } catch (e) { res.status(400).send(e.message); } });
router.get('/download', (req, res) => { try { const a = ws.getAbsoluteFilePath(req.query.path, rootRel(req.query.projectId)); if (!fs.existsSync(a)) return res.status(404).send('Not found'); res.download(a, path.basename(a)); } catch (e) { res.status(400).send(e.message); } });
router.put('/file', (req, res) => { try { res.json(ws.writeFileContent(req.body?.path, req.body?.content ?? '', rootRel(req.body?.projectId))); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/folder', (req, res) => { try { res.json(ws.createFolder(req.body?.path, rootRel(req.body?.projectId))); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/rename', (req, res) => { try { res.json(ws.renameEntry(req.body?.oldPath, req.body?.newPath, rootRel(req.body?.projectId))); } catch (e) { res.status(400).json({ error: e.message }); } });
router.delete('/entry', (req, res) => { try { res.json(ws.deleteEntry(req.query.path || req.body?.path, rootRel(req.query.projectId || req.body?.projectId))); } catch (e) { res.status(400).json({ error: e.message }); } });
router.get('/search', (req, res) => { try { res.json({ results: ws.searchWorkspace(req.query.q || '', { projectRootRel: rootRel(req.query.projectId) }) }); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/upload', upload.array('files', 50), (req, res) => {
  try {
    res.json({ uploaded: ws.saveUploadedFiles(req.files || [], req.body?.targetDir || '', { extractZip: req.body?.extractZip === 'true' || req.body?.extractZip === true, projectRootRel: rootRel(req.body?.projectId) }) });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
