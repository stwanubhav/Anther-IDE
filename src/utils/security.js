'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PATHS } = require('../config');

let cachedSecret = null;

function getAppSecret() {
  if (cachedSecret) return cachedSecret;
  if (process.env.APP_SECRET && process.env.APP_SECRET.length >= 16) {
    cachedSecret = crypto.createHash('sha256').update(process.env.APP_SECRET).digest();
    return cachedSecret;
  }
  try {
    if (fs.existsSync(PATHS.secretFile)) {
      const hex = fs.readFileSync(PATHS.secretFile, 'utf8').trim();
      if (hex.length === 64) { cachedSecret = Buffer.from(hex, 'hex'); return cachedSecret; }
    }
  } catch (_) {}
  const key = crypto.randomBytes(32);
  fs.mkdirSync(path.dirname(PATHS.secretFile), { recursive: true });
  fs.writeFileSync(PATHS.secretFile, key.toString('hex'), { mode: 0o600 });
  cachedSecret = key;
  return cachedSecret;
}

function encryptSecret(plaintext) {
  if (!plaintext) return '';
  const key = getAppSecret();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptSecret(ciphertext) {
  if (!ciphertext) return '';
  if (!String(ciphertext).startsWith('enc:')) return String(ciphertext);
  try {
    const parts = String(ciphertext).split(':');
    if (parts.length !== 4) return '';
    const [, ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getAppSecret(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
  } catch (_) { return ''; }
}

function maskSecret(secret) {
  if (!secret) return '';
  const s = String(secret);
  return s.length <= 8 ? '••••••••' : `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, keyHex] = stored.split(':');
  const derived = crypto.scryptSync(String(password), salt, 32);
  const expected = Buffer.from(keyHex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function resolveSafePath(baseDir, relPath = '') {
  const resolvedBase = path.resolve(baseDir);
  const normalizedRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const target = path.resolve(resolvedBase, normalizedRel);
  const relCheck = path.relative(resolvedBase, target);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Access denied: path escapes workspace (${relPath})`);
  }
  return target;
}

function toSafeRelPath(baseDir, absPath) {
  return path.relative(path.resolve(baseDir), path.resolve(absPath)).replace(/\\/g, '/');
}

function sanitizeFilename(name) {
  return String(name || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.{2,}/g, '.').trim() || 'file';
}

module.exports = {
  encryptSecret,
  decryptSecret,
  maskSecret,
  hashPassword,
  verifyPassword,
  generateSessionToken,
  resolveSafePath,
  toSafeRelPath,
  sanitizeFilename,
};
