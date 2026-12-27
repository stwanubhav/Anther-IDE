'use strict';

const express = require('express');
const py = require('../services/pythonService');

const router = express.Router();

router.get('/status', async (req, res) => {
  try {
    const st = await py.getPythonStatus(req.query.projectRootRel || '.');
    res.json(st);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/run', async (req, res) => {
  try {
    const b = req.body || {};
    const result = await py.runPython({
      file: b.file || '',
      code: b.code || '',
      args: b.args || '',
      stdin: b.stdin || '',
      timeoutMs: b.timeoutMs || 60000,
      projectRootRel: b.projectRootRel || '.',
    });
    res.json(result);
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

router.post('/install', async (req, res) => {
  try {
    const result = await py.installPythonPackage(req.body?.package || '');
    res.status(result.ok ? 200 : 400).json(result);
  } catch (e) { res.status(400).json({ ok: false, error: e.message }); }
});

module.exports = router;
