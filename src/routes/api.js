'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const { getDb, getAllSettings, setSetting, createBackupFile, getSetting } = require('../db');
const { listProviders, saveProvider, deleteProvider, upsertCustomModel, deleteModel, fetchModelsFromProvider, testProviderConnection } = require('../services/aiProviders');
const { getTunnelStatus, startTunnel, stopTunnel } = require('../services/tunnelService');
const { hashPassword, verifyPassword, generateSessionToken } = require('../utils/security');
const { PORT, PATHS } = require('../config');

const router = express.Router();

router.get('/auth/status', (req, res) => {
  const requireAuth = getSetting('security.require_auth', 'false') === 'true';
  const hasPassword = Boolean(getSetting('security.password_hash', ''));
  res.json({ requireAuth: requireAuth && hasPassword, authenticated: !requireAuth || !hasPassword || Boolean(req.authenticated), hasPassword });
});

router.post('/auth/login', (req, res) => {
  const { password } = req.body || {};
  const stored = getSetting('security.password_hash', '');
  if (!stored) return res.json({ ok: true, token: null });
  if (!verifyPassword(password || '', stored)) return res.status(401).json({ error: 'Invalid password' });
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + 30 * 86400 * 1000).toISOString();
  getDb().prepare('INSERT INTO auth_sessions (token, label, expires_at) VALUES (?, ?, ?)').run(token, req.headers['user-agent']?.slice(0, 80) || 'web', expiresAt);
  res.setHeader('Set-Cookie', `aether_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}`);
  res.json({ ok: true, token, expiresAt });
});

router.post('/auth/logout', (req, res) => {
  if (req.sessionToken) getDb().prepare('DELETE FROM auth_sessions WHERE token=?').run(req.sessionToken);
  res.setHeader('Set-Cookie', 'aether_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

router.get('/health', (_req, res) => {
  res.json({
    ok: true, name: 'Aether IDE', version: '2.0.0',
    rootDir: PATHS.root, workspaceDir: PATHS.workspace, skillsDir: PATHS.skills,
    dbPath: PATHS.db, binDir: PATHS.bin,
    shellPrompt: process.platform === 'win32' ? 'PS>' : '$',
    nodeVersion: process.version, platform: process.platform, port: PORT,
    uptimeSec: Math.round(process.uptime()),
  });
});

router.get('/settings', (_req, res) => res.json({ settings: getAllSettings() }));
router.put('/settings', (req, res) => {
  for (const [k, v] of Object.entries(req.body || {})) {
    if (k === 'security.new_password') {
      if (v && String(v).trim().length >= 4) { setSetting('security.password_hash', hashPassword(String(v).trim())); setSetting('security.require_auth', 'true'); }
      else if (v === '') { setSetting('security.password_hash', ''); setSetting('security.require_auth', 'false'); }
      continue;
    }
    if (k === 'security.password_hash') continue;
    setSetting(k, v);
  }
  res.json({ settings: getAllSettings() });
});

router.get('/providers', (_req, res) => res.json({ providers: listProviders() }));
router.post('/providers', (req, res) => { try { res.json({ provider: saveProvider(req.body || {}) }); } catch (e) { res.status(400).json({ error: e.message }); } });
router.put('/providers/:id', (req, res) => { try { res.json({ provider: saveProvider({ ...(req.body || {}), id: req.params.id }) }); } catch (e) { res.status(400).json({ error: e.message }); } });
router.delete('/providers/:id', (req, res) => res.json(deleteProvider(req.params.id)));
router.post('/providers/:id/fetch-models', async (req, res) => { try { res.json(await fetchModelsFromProvider(req.params.id)); } catch (e) { res.status(400).json({ error: e.message }); } });
router.post('/providers/:id/models', (req, res) => { try { res.json({ model: upsertCustomModel(req.params.id, req.body || {}), providers: listProviders() }); } catch (e) { res.status(400).json({ error: e.message }); } });
router.delete('/models/:id', (req, res) => res.json(deleteModel(req.params.id)));
router.post('/providers/:id/test', async (req, res) => { try { res.json(await testProviderConnection(req.params.id, req.body?.model_id || null)); } catch (e) { res.status(400).json({ ok: false, error: e.message }); } });

router.get('/tunnel', (_req, res) => res.json(getTunnelStatus(PORT)));
router.post('/tunnel/start', async (req, res) => res.json(await startTunnel({ provider: req.body?.provider || 'localtunnel', port: PORT, subdomain: req.body?.subdomain || '' })));
router.post('/tunnel/stop', async (_req, res) => res.json(await stopTunnel()));

router.post('/backup', (_req, res) => { try { const p = createBackupFile(); res.json({ ok: true, file: path.basename(p), path: p }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.get('/backups', (_req, res) => {
  const files = fs.existsSync(PATHS.backups) ? fs.readdirSync(PATHS.backups).filter((f) => f.endsWith('.db')).sort().reverse().map((f) => ({ name: f, size: fs.statSync(path.join(PATHS.backups, f)).size })) : [];
  res.json({ backups: files });
});
router.get('/backups/:name', (req, res) => {
  const safe = path.basename(req.params.name);
  const full = path.join(PATHS.backups, safe);
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'Not found' });
  res.download(full, safe);
});

module.exports = router;
