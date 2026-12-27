'use strict';

const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const { PATHS, ensureDirectories } = require('../config');
const workspaceService = require('./workspaceService');

const PYLIBS_DIR = path.join(PATHS.root, 'pylibs');
let cachedPythonCmd = null;

function ensurePylibs() {
  ensureDirectories();
  fs.mkdirSync(PYLIBS_DIR, { recursive: true });
}

function probeCmd(cmd) {
  return new Promise((resolve) => {
    execFile(cmd, ['--version'], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return resolve(null);
      const out = String(stdout || stderr || '').trim();
      resolve(out ? { cmd, version: out } : null);
    });
  });
}

async function detectPython() {
  if (cachedPythonCmd) {
    const stillOk = await probeCmd(cachedPythonCmd.cmd);
    if (stillOk) return stillOk;
  }
  const candidates = process.platform === 'win32'
    ? ['python', 'py', 'python3']
    : ['python3', 'python'];
  for (const c of candidates) {
    const info = await probeCmd(c);
    if (info) { cachedPythonCmd = info; return info; }
  }
  return null;
}

function buildPythonEnv() {
  ensurePylibs();
  const sep = path.delimiter;
  const existing = process.env.PYTHONPATH || '';
  return {
    ...process.env,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    PYTHONPATH: existing ? `${PYLIBS_DIR}${sep}${existing}` : PYLIBS_DIR,
  };
}

function listPythonScripts(projectRootRel = '.') {
  const root = workspaceService.getProjectRoot(projectRootRel);
  const scripts = [];
  const ignore = new Set(['node_modules', '.git', '__pycache__', 'pylibs', '.npm-cache']);
  function walk(dir, rel = '') {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      if (ignore.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(full, r);
      else if (e.name.toLowerCase().endsWith('.py')) {
        let size = 0;
        try { size = fs.statSync(full).size; } catch (_) {}
        scripts.push({ path: r, name: e.name, size });
      }
    }
  }
  walk(root);
  scripts.sort((a, b) => a.path.localeCompare(b.path));
  return scripts;
}

async function listInstalledPackages(pyCmd) {
  return new Promise((resolve) => {
    execFile(pyCmd, ['-m', 'pip', 'list', '--format=json'], { env: buildPythonEnv(), timeout: 10000, windowsHide: true }, (err, stdout) => {
      if (err) {
        // Fallback: list dist-info dirs in isolated pylibs folder
        try {
          const dirs = fs.readdirSync(PYLIBS_DIR).filter((d) => d.endsWith('.dist-info')).map((d) => {
            const name = d.replace(/\.dist-info$/, '').split('-')[0];
            return { name, version: d.replace(/\.dist-info$/, '').split('-').slice(1).join('-') || 'local' };
          });
          return resolve(dirs);
        } catch (_) { return resolve([]); }
      }
      try { resolve(JSON.parse(stdout || '[]')); } catch (_) { resolve([]); }
    });
  });
}

async function getPythonStatus(projectRootRel = '.') {
  ensurePylibs();
  const py = await detectPython();
  const scripts = listPythonScripts(projectRootRel);
  if (!py) return { available: false, cmd: null, version: null, pylibsDir: PYLIBS_DIR, scripts, packages: [] };
  const packages = await listInstalledPackages(py.cmd);
  return { available: true, cmd: py.cmd, version: py.version, pylibsDir: PYLIBS_DIR, scripts, packages };
}

function splitArgs(str = '') {
  const s = String(str || '').trim();
  if (!s) return [];
  const out = [];
  const rx = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = rx.exec(s)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

async function runPython({ file = '', code = '', args = '', stdin = '', timeoutMs = 60000, projectRootRel = '.' }) {
  const py = await detectPython();
  if (!py) throw new Error('Python interpreter (python3 / python) not found on server.');
  const cwd = workspaceService.getProjectRoot(projectRootRel);
  const parsedArgs = Array.isArray(args) ? args.map(String) : splitArgs(args);

  let pyArgs = [];
  let tempPath = null;
  if (file) {
    const abs = workspaceService.getAbsoluteFilePath(file, projectRootRel);
    if (!fs.existsSync(abs)) throw new Error(`Python file not found: ${file}`);
    pyArgs = [abs, ...parsedArgs];
  } else if (String(code || '').trim()) {
    tempPath = path.join(PATHS.uploads, `_pyrun_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.py`);
    fs.mkdirSync(path.dirname(tempPath), { recursive: true });
    fs.writeFileSync(tempPath, String(code), 'utf8');
    pyArgs = [tempPath, ...parsedArgs];
  } else {
    throw new Error('Provide a Python file path or inline code to run.');
  }

  const started = Date.now();
  const limitMs = Math.min(300000, Math.max(2000, Number(timeoutMs) || 60000));

  return new Promise((resolve) => {
    const proc = spawn(py.cmd, pyArgs, { cwd, env: buildPythonEnv(), windowsHide: true });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill('SIGKILL'); } catch (_) {}
    }, limitMs);

    proc.stdout.on('data', (d) => { if (stdout.length < 200000) stdout += d.toString(); });
    proc.stderr.on('data', (d) => { if (stderr.length < 100000) stderr += d.toString(); });
    proc.on('error', (err) => {
      clearTimeout(timer);
      if (tempPath) try { fs.unlinkSync(tempPath); } catch (_) {}
      resolve({ ok: false, exitCode: 1, stdout, stderr: err.message, durationMs: Date.now() - started, timedOut: false, python: py.version });
    });
    proc.on('close', (codeVal) => {
      clearTimeout(timer);
      if (tempPath) try { fs.unlinkSync(tempPath); } catch (_) {}
      resolve({
        ok: codeVal === 0 && !timedOut,
        exitCode: timedOut ? 124 : (codeVal ?? 0),
        stdout: stdout || '',
        stderr: timedOut ? `${stderr}\n[Timed out after ${limitMs}ms]`.trim() : (stderr || ''),
        durationMs: Date.now() - started,
        timedOut,
        python: py.version,
      });
    });

    if (stdin) {
      try { proc.stdin.write(String(stdin)); } catch (_) {}
    }
    try { proc.stdin.end(); } catch (_) {}
  });
}

async function installPythonPackage(pkgSpec) {
  const py = await detectPython();
  if (!py) throw new Error('Python not found on server.');
  const spec = String(pkgSpec || '').trim();
  if (!spec || !/^[a-zA-Z0-9._\-\[\]>=<,!]+$/.test(spec)) {
    throw new Error('Invalid package name. Example: python-pptx, pillow, numpy');
  }
  ensurePylibs();
  return new Promise((resolve) => {
    const args = ['-m', 'pip', 'install', '--no-input', '--target', PYLIBS_DIR, spec];
    execFile(py.cmd, args, { env: buildPythonEnv(), timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        package: spec,
        targetDir: PYLIBS_DIR,
        output: [stdout, stderr].filter(Boolean).join('\n').trim() || (err ? err.message : 'Installed'),
      });
    });
  });
}

module.exports = { getPythonStatus, runPython, installPythonPackage, listPythonScripts, PYLIBS_DIR };
