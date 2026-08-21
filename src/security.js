'use strict';
/**
 * security.js — passwords, signed cookies, sessions, the admin PIN, and the
 * tamper-evident hash chain over cast votes.
 *
 * No external crypto dependency: everything here is node:crypto.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const db = require('./db');
const { SESSION, ACCOUNT } = require('./flags');
const { PIN_FILE, SECRET_FILE, VOTER_SESSION_MS, ADMIN_SESSION_MS } = require('./config');
const bits = require('./bitwise');

/* ------------------------------------------------------------------ *
 * Server secret (persisted, so sessions survive a restart)
 * ------------------------------------------------------------------ */
function loadSecret() {
  try {
    const raw = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    if (raw.length >= 32) return Buffer.from(raw, 'hex');
  } catch {
    /* first run */
  }
  const secret = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, secret.toString('hex'), { mode: 0o600 });
  return secret;
}
const SECRET = loadSecret();

function hmac(value) {
  return crypto.createHmac('sha256', SECRET).update(String(value)).digest('hex');
}

function timingSafeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/* ------------------------------------------------------------------ *
 * Passwords — scrypt with a per-password salt
 * ------------------------------------------------------------------ */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltHex, keyHex] = parts;
  try {
    const key = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), keyHex.length / 2, {
      N: Number(N),
      r: Number(r),
      p: Number(p),
    });
    return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
  } catch {
    return false;
  }
}

/** Reject the obviously weak stuff without being precious about it. */
function passwordProblem(password) {
  const pw = String(password || '');
  if (pw.length < 8) return 'Password must be at least 8 characters.';
  if (pw.length > 200) return 'Password is too long.';
  if (!/[A-Za-z]/.test(pw)) return 'Password must contain at least one letter.';
  if (!/[0-9]/.test(pw)) return 'Password must contain at least one number.';
  return null;
}

/* ------------------------------------------------------------------ *
 * Cookies
 * ------------------------------------------------------------------ */
const COOKIE_VOTER = 'blt_voter';
const COOKIE_ADMIN = 'blt_admin';

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function signCookie(sessionId) {
  return `${sessionId}.${hmac(sessionId)}`;
}

function unsignCookie(value) {
  if (!value || typeof value !== 'string') return null;
  const idx = value.lastIndexOf('.');
  if (idx < 0) return null;
  const id = value.slice(0, idx);
  const sig = value.slice(idx + 1);
  return timingSafeEqual(sig, hmac(id)) ? id : null;
}

function setCookie(res, name, value, maxAgeMs) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(maxAgeMs / 1000)}`,
  ];
  const prev = res.getHeader('Set-Cookie');
  const next = prev ? (Array.isArray(prev) ? prev.concat(parts.join('; ')) : [prev, parts.join('; ')]) : [parts.join('; ')];
  res.setHeader('Set-Cookie', next);
}

function clearCookie(res, name) {
  const prev = res.getHeader('Set-Cookie');
  const val = `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
  const next = prev ? (Array.isArray(prev) ? prev.concat(val) : [prev, val]) : [val];
  res.setHeader('Set-Cookie', next);
}

/* ------------------------------------------------------------------ *
 * Sessions (stored in SQL — a server restart does not log anyone out)
 * ------------------------------------------------------------------ */
function createSession({ kind, studentId = null, label = '', data = {} }) {
  const id = crypto.randomBytes(24).toString('hex');
  const now = Date.now();
  const ttl = bits.has(kind, SESSION.ADMIN) ? ADMIN_SESSION_MS : VOTER_SESSION_MS;
  db.run(
    `INSERT INTO sessions(id, kind, student_id, label, flags, data, created_at, last_seen_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    kind | 0,
    studentId,
    label,
    0,
    JSON.stringify(data || {}),
    now,
    now,
    now + ttl
  );
  return { id, kind, studentId, expiresAt: now + ttl };
}

function readSession(sessionId) {
  if (!sessionId) return null;
  const row = db.get('SELECT * FROM sessions WHERE id = ?', sessionId);
  if (!row) return null;
  if (bits.has(row.flags, SESSION.REVOKED)) return null;
  if (row.expires_at < Date.now()) {
    db.run('DELETE FROM sessions WHERE id = ?', sessionId);
    return null;
  }
  return row;
}

/** Sliding expiry — an active voter is never timed out mid-ballot. */
function touchSession(sessionId) {
  const now = Date.now();
  const row = db.get('SELECT kind FROM sessions WHERE id = ?', sessionId);
  if (!row) return;
  const ttl = bits.has(row.kind, SESSION.ADMIN) ? ADMIN_SESSION_MS : VOTER_SESSION_MS;
  db.run('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?', now, now + ttl, sessionId);
}

function destroySession(sessionId) {
  if (sessionId) db.run('DELETE FROM sessions WHERE id = ?', sessionId);
}

function purgeExpiredSessions() {
  db.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
}

/* ------------------------------------------------------------------ *
 * Admin PIN
 * ------------------------------------------------------------------ */
function generatePin() {
  // Uniform over 000000..999999, no modulo bias.
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * The PIN is stable across restarts (a crash must never lock the host out), so
 * it is kept in data/admin-pin.txt next to the database, with its hash in SQL
 * as the thing actually checked at login.
 */
function ensurePin({ reset = false } = {}) {
  let pin = null;
  if (!reset) {
    try {
      const raw = fs.readFileSync(PIN_FILE, 'utf8').trim();
      if (/^\d{6}$/.test(raw)) pin = raw;
    } catch {
      /* first run */
    }
  }
  if (!pin) {
    pin = generatePin();
    fs.writeFileSync(PIN_FILE, pin, { mode: 0o600 });
  }
  const stored = db.getSetting('admin_pin_hash');
  const expected = hmac('pin:' + pin);
  if (stored !== expected) db.setSetting('admin_pin_hash', expected);
  return pin;
}

function verifyPin(pin) {
  const stored = db.getSetting('admin_pin_hash');
  if (!stored) return false;
  return timingSafeEqual(stored, hmac('pin:' + String(pin).trim()));
}

/* ---- PIN brute-force throttle (per client IP) ---------------------- */
const pinAttempts = new Map();
const PIN_MAX_ATTEMPTS = 5;
const PIN_LOCKOUT_MS = 60 * 1000;

function pinLockRemaining(ip) {
  const entry = pinAttempts.get(ip);
  if (!entry) return 0;
  if (entry.count < PIN_MAX_ATTEMPTS) return 0;
  const remaining = entry.until - Date.now();
  if (remaining <= 0) {
    pinAttempts.delete(ip);
    return 0;
  }
  return remaining;
}

function notePinFailure(ip) {
  const entry = pinAttempts.get(ip) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= PIN_MAX_ATTEMPTS) entry.until = Date.now() + PIN_LOCKOUT_MS;
  pinAttempts.set(ip, entry);
}

function clearPinFailures(ip) {
  pinAttempts.delete(ip);
}

/* ---- Login throttle (per student key) ------------------------------ */
const loginAttempts = new Map();
const LOGIN_MAX_ATTEMPTS = 8;
const LOGIN_LOCKOUT_MS = 45 * 1000;

function loginLockRemaining(key) {
  const entry = loginAttempts.get(key);
  if (!entry || entry.count < LOGIN_MAX_ATTEMPTS) return 0;
  const remaining = entry.until - Date.now();
  if (remaining <= 0) {
    loginAttempts.delete(key);
    return 0;
  }
  return remaining;
}

function noteLoginFailure(key) {
  const entry = loginAttempts.get(key) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) entry.until = Date.now() + LOGIN_LOCKOUT_MS;
  loginAttempts.set(key, entry);
}

function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

/* ------------------------------------------------------------------ *
 * Vote hash chain — tamper evidence
 * ------------------------------------------------------------------ */
/**
 * Each vote's hash covers the previous vote's hash. Editing or deleting any row
 * later breaks every hash after it, which `verifyChain` will report.
 */
function chainHash(prevHash, payload) {
  return crypto.createHash('sha256').update(String(prevHash) + '|' + JSON.stringify(payload)).digest('hex');
}

function lastChainHash() {
  const row = db.get('SELECT hash FROM votes ORDER BY id DESC LIMIT 1');
  return row ? row.hash : 'genesis';
}

function verifyChain() {
  const rows = db.all('SELECT id, student_id, position_id, runner_id, cast_at, prev_hash, hash FROM votes ORDER BY id ASC');
  let prev = 'genesis';
  const broken = [];
  for (const row of rows) {
    const expected = chainHash(prev, {
      s: row.student_id,
      p: row.position_id,
      r: row.runner_id,
      t: row.cast_at,
    });
    if (row.prev_hash !== prev || row.hash !== expected) broken.push(row.id);
    prev = row.hash;
  }
  return { total: rows.length, broken, intact: broken.length === 0 };
}

/**
 * Re-anchor the chain after an ADMIN deletion of some (not all) votes.
 *
 * Deleting a single voter's rows would otherwise break every hash after them and
 * make the Integrity tab cry tampering over an authorised action. Rebuilding is
 * only ever done from an explicit admin command, and every rebuild is counted in
 * `chain_rebuilds` and written to the audit log — so "the chain verifies" never
 * silently hides that history was rewritten.
 */
function rebuildChain() {
  const rows = db.all('SELECT id, student_id, position_id, runner_id, cast_at FROM votes ORDER BY id ASC');
  let prev = 'genesis';
  db.tx(() => {
    for (const row of rows) {
      const hash = chainHash(prev, { s: row.student_id, p: row.position_id, r: row.runner_id, t: row.cast_at });
      db.run('UPDATE votes SET prev_hash = ?, hash = ? WHERE id = ?', prev, hash, row.id);
      prev = hash;
    }
  });
  const count = Number(db.getSetting('chain_rebuilds', '0')) + 1;
  db.setSetting('chain_rebuilds', String(count));
  return { rows: rows.length, rebuilds: count };
}

/** How many times the chain has been re-anchored by an admin action. */
function chainRebuilds() {
  return Number(db.getSetting('chain_rebuilds', '0'));
}

/** Short human-readable receipt shown to the voter after submitting. */
function makeReceipt() {
  return crypto.randomBytes(4).toString('hex').toUpperCase().replace(/(.{4})/, '$1-');
}

/* ------------------------------------------------------------------ *
 * Request helpers
 * ------------------------------------------------------------------ */
function clientIp(req) {
  return (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';
}

/** Attaches req.session / req.student / req.admin. */
function attachSession(req) {
  const cookies = parseCookies(req);
  req.cookies = cookies;

  const voterId = unsignCookie(cookies[COOKIE_VOTER]);
  const voterSession = voterId ? readSession(voterId) : null;
  if (voterSession && bits.has(voterSession.kind, SESSION.VOTER)) {
    req.session = voterSession;
    req.student = db.get('SELECT * FROM students WHERE id = ?', voterSession.student_id) || null;
    if (req.student && bits.has(req.student.flags, ACCOUNT.SUSPENDED)) {
      req.student = null;
      req.session = null;
    }
  }

  const adminId = unsignCookie(cookies[COOKIE_ADMIN]);
  const adminSession = adminId ? readSession(adminId) : null;
  if (adminSession && bits.has(adminSession.kind, SESSION.ADMIN)) {
    req.admin = adminSession;
  }
  return req;
}

module.exports = {
  COOKIE_VOTER,
  COOKIE_ADMIN,
  hmac,
  timingSafeEqual,
  hashPassword,
  verifyPassword,
  passwordProblem,
  parseCookies,
  signCookie,
  unsignCookie,
  setCookie,
  clearCookie,
  createSession,
  readSession,
  touchSession,
  destroySession,
  purgeExpiredSessions,
  ensurePin,
  verifyPin,
  generatePin,
  pinLockRemaining,
  notePinFailure,
  clearPinFailures,
  loginLockRemaining,
  noteLoginFailure,
  clearLoginFailures,
  chainHash,
  lastChainHash,
  verifyChain,
  rebuildChain,
  chainRebuilds,
  makeReceipt,
  clientIp,
  attachSession,
};
