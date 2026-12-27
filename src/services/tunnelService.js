'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { PATHS, PORT } = require('../config');
const { setSetting, getSetting } = require('../db');

let activeTunnel = null;
let cloudflaredProc = null;
let state = { status: 'stopped', provider: 'localtunnel', publicUrl: null, error: null, startedAt: null };

function getLanUrls(port = PORT) {
  const nets = os.networkInterfaces();
  const urls = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) urls.push(`http://${net.address}:${port}`);
    }
  }
  return urls;
}

function hasLocalCloudflared() {
  const p = path.join(PATHS.bin, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  return fs.existsSync(p) ? p : null;
}

function getTunnelStatus(port = PORT) {
  return {
    ...state,
    localUrl: `http://localhost:${port}`,
    lanUrls: getLanUrls(port),
    hasLocalCloudflared: Boolean(hasLocalCloudflared()),
    requireAuth: getSetting('security.require_auth', 'false') === 'true',
  };
}

async function startTunnel({ provider = 'localtunnel', port = PORT, subdomain = '' } = {}) {
  await stopTunnel();
  state = { status: 'starting', provider, publicUrl: null, error: null, startedAt: null };
  setSetting('tunnel.provider', provider);
  if (subdomain !== undefined) setSetting('tunnel.subdomain', subdomain);

  if (provider === 'cloudflared') {
    const bin = hasLocalCloudflared();
    if (!bin) {
      state = { status: 'error', provider, publicUrl: null, error: `Place cloudflared in ${PATHS.bin} to use Cloudflare Quick Tunnel.`, startedAt: null };
      return getTunnelStatus(port);
    }
    return new Promise((resolve) => {
      const proc = spawn(bin, ['tunnel', '--url', `http://127.0.0.1:${port}`], { windowsHide: true });
      cloudflaredProc = proc;
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; state.status = 'error'; state.error = 'Timed out waiting for Cloudflare URL.'; resolve(getTunnelStatus(port)); } }, 25000);
      const onOut = (chunk) => {
        const m = chunk.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (m && !done) { done = true; clearTimeout(timer); state = { status: 'running', provider: 'cloudflared', publicUrl: m[0], error: null, startedAt: new Date().toISOString() }; resolve(getTunnelStatus(port)); }
      };
      proc.stdout.on('data', onOut); proc.stderr.on('data', onOut);
      proc.on('exit', () => { cloudflaredProc = null; if (state.status === 'running') { state.status = 'stopped'; state.publicUrl = null; } });
    });
  }

  try {
    const localtunnel = require('localtunnel');
    const opts = { port };
    if (subdomain && subdomain.trim()) opts.subdomain = subdomain.trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
    const t = await localtunnel(opts);
    activeTunnel = t;
    t.on('close', () => { if (activeTunnel === t) { activeTunnel = null; state.status = 'stopped'; state.publicUrl = null; } });
    t.on('error', (err) => { state.status = 'error'; state.error = err.message; });
    state = { status: 'running', provider: 'localtunnel', publicUrl: t.url, error: null, startedAt: new Date().toISOString() };
    return getTunnelStatus(port);
  } catch (err) {
    state = { status: 'error', provider, publicUrl: null, error: err.message, startedAt: null };
    return getTunnelStatus(port);
  }
}

async function stopTunnel() {
  if (activeTunnel) { try { activeTunnel.close(); } catch (_) {} activeTunnel = null; }
  if (cloudflaredProc) { try { cloudflaredProc.kill(); } catch (_) {} cloudflaredProc = null; }
  state = { status: 'stopped', provider: state.provider || 'localtunnel', publicUrl: null, error: null, startedAt: null };
  return getTunnelStatus();
}

module.exports = { getTunnelStatus, startTunnel, stopTunnel, getLanUrls };
