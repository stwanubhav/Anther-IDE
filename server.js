'use strict';

const path = require('path');
const http = require('http');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const { WebSocketServer } = require('ws');
const { PATHS, PORT, HOST, ensureDirectories } = require('./src/config');
const { getDb, getSetting } = require('./src/db');
const { syncSkillsFromDisk } = require('./src/services/skillService');
const { attachTerminalWebSocket } = require('./src/services/terminalService');
const { getLanUrls, startTunnel, stopTunnel } = require('./src/services/tunnelService');

ensureDirectories();
getDb();
// Reset any orphaned "running" flags from before a server restart
try { getDb().prepare("UPDATE conversations SET status='idle', active_task_id='' WHERE status='running'").run(); } catch (_) {}
syncSkillsFromDisk();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '25mb' }));
app.use(express.urlencoded({ extended: true, limit: '25mb' }));

function parseCookies(h = '') {
  const out = {};
  for (const part of String(h).split(';')) {
    const i = part.indexOf('=');
    if (i !== -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

app.use((req, _res, next) => {
  const c = parseCookies(req.headers.cookie || '');
  const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const tok = bearer || c.aether_session || req.query.token || '';
  const valid = tok ? getDb().prepare("SELECT token FROM auth_sessions WHERE token=? AND expires_at > datetime('now')").get(tok) : null;
  req.sessionToken = valid ? tok : null;
  req.authenticated = Boolean(valid);
  next();
});

function authGate(req, res, next) {
  const reqAuth = getSetting('security.require_auth', 'false') === 'true';
  const hasPw = Boolean(getSetting('security.password_hash', ''));
  if (!reqAuth || !hasPw || req.authenticated) return next();
  return res.status(401).json({ error: 'Authentication required', requireAuth: true });
}

app.use('/vendor/codemirror', express.static(path.join(PATHS.nodeModules, 'codemirror')));
app.use('/vendor/marked', express.static(path.join(PATHS.nodeModules, 'marked')));
app.use('/vendor/highlight', express.static(path.join(PATHS.nodeModules, '@highlightjs', 'cdn-assets')));
app.use(express.static(PATHS.public, { index: 'index.html' }));

app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/health') return next();
  return authGate(req, res, next);
});

app.use('/api', require('./src/routes/api'));
app.use('/api/workspace', require('./src/routes/workspace'));
app.use('/api/chat', require('./src/routes/chat'));
app.use('/api/memory', require('./src/routes/memory'));
app.use('/api/skills', require('./src/routes/skills'));
app.use('/api/tokens', require('./src/routes/tokens'));
app.use('/api/supervisor', require('./src/routes/supervisor'));
app.use('/api/python', require('./src/routes/python'));

app.get('*', (req, res, next) => (req.path.startsWith('/api/') ? next() : res.sendFile(path.join(PATHS.public, 'index.html'))));
app.use((err, _req, res, _next) => { console.error('[Aether Error]', err); res.status(err.status || 500).json({ error: err.message || 'Internal error' }); });

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });
attachTerminalWebSocket(wss);

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname !== '/ws/terminal') return socket.destroy();
  const reqAuth = getSetting('security.require_auth', 'false') === 'true';
  const hasPw = Boolean(getSetting('security.password_hash', ''));
  if (reqAuth && hasPw) {
    const c = parseCookies(req.headers.cookie || '');
    const tok = c.aether_session || url.searchParams.get('token') || '';
    if (!tok || !getDb().prepare("SELECT token FROM auth_sessions WHERE token=? AND expires_at > datetime('now')").get(tok)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      return socket.destroy();
    }
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

server.listen(PORT, HOST, async () => {
  const lan = getLanUrls(PORT);
  console.log(`\n✦ Aether IDE v2.0 (24x7 Detached Agentic Web IDE)`);
  console.log(`  Local:   http://localhost:${PORT}`);
  if (lan.length) console.log(`  LAN:     ${lan[0]}`);
  console.log(`  Storage: ${PATHS.root}`);
  console.log(`  DB:      ${PATHS.db}\n`);
  if (process.argv.includes('--share') || process.env.AUTO_SHARE === 'true') {
    const st = await startTunnel({ provider: process.env.TUNNEL_PROVIDER || getSetting('tunnel.provider', 'localtunnel'), port: PORT, subdomain: getSetting('tunnel.subdomain', '') });
    console.log(st.publicUrl ? `✓ Public URL: ${st.publicUrl}` : `! Tunnel failed: ${st.error}`);
  }
});

async function shutdown() { await stopTunnel(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2500); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
