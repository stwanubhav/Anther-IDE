'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const workspaceService = require('./workspaceService');

function attachTerminalWebSocket(wss) {
  wss.on('connection', (ws) => {
    const cwd = workspaceService.getProjectRoot('.');
    const isWin = process.platform === 'win32';
    const shell = isWin ? 'powershell.exe' : (fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh');
    const shellArgs = isWin ? ['-NoLogo', '-NoExit'] : ['-i'];
    let proc = null;
    try {
      proc = spawn(shell, shellArgs, { cwd, env: { ...process.env, TERM: 'xterm-color' }, windowsHide: true });
    } catch (err) {
      ws.send(JSON.stringify({ type: 'output', data: `Failed to start shell: ${err.message}\r\n` }));
      ws.close();
      return;
    }
    ws.send(JSON.stringify({ type: 'ready', cwd }));
    const send = (chunk) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'output', data: chunk.toString() })); };
    proc.stdout.on('data', send);
    proc.stderr.on('data', send);
    proc.on('exit', (code) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'exit', code })); });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'input' && proc.stdin.writable) proc.stdin.write(msg.data);
        else if (msg.type === 'kill') proc.kill();
      } catch (_) {
        if (proc.stdin.writable) proc.stdin.write(raw.toString());
      }
    });
    ws.on('close', () => { if (proc && !proc.killed) try { proc.kill(); } catch (_) {} });
  });
}

module.exports = { attachTerminalWebSocket };
