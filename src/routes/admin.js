'use strict';
/**
 * admin.js — the ballot management console API.
 *
 * Admin access is a 6-digit PIN printed to the terminal at startup. The session
 * that PIN buys is stored in SQL, so refreshing /admin — or restarting the
 * server — puts the host straight back on the dashboard with the PIN unchanged.
 */
const express = require('express');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');

const db = require('../db');
const bits = require('../bitwise');
const security = require('../security');
const students = require('../services/students');
const ballot = require('../services/ballot');
const emailRules = require('../emailrules');
const importer = require('../importer');
const exporter = require('../export/build');
const realtime = require('../realtime');
const norm = require('../normalize');
const { SESSION, EXPORT, AUDIT, CAP, ACCOUNT } = require('../flags');
const { UPLOAD_DIR, DATA_DIR, MAX_UPLOAD_BYTES, MAX_IMPORT_BYTES, ADMIN_SESSION_MS } = require('../config');

const router = express.Router();

const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname || '') || '.png').toLowerCase().slice(0, 5);
      cb(null, `${req.uploadPrefix || 'img'}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const ok = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'].includes(file.mimetype);
    cb(ok ? null : new Error('Only PNG, JPG, WEBP, GIF or SVG images are allowed.'), ok);
  },
});

const fileUpload = multer({
  dest: path.join(DATA_DIR, 'tmp'),
  limits: { fileSize: MAX_IMPORT_BYTES },
});

/* ------------------------------------------------------------------ *
 * Auth
 * ------------------------------------------------------------------ */
function requireAdmin(req, res, next) {
  if (!req.admin) return next(students.httpError(401, 'Admin PIN required.'));
  security.touchSession(req.admin.id);
  next();
}

router.post('/login', (req, res, next) => {
  try {
    const ip = security.clientIp(req);
    const lock = security.pinLockRemaining(ip);
    if (lock > 0) {
      throw students.httpError(429, `Too many incorrect PINs. Try again in ${Math.ceil(lock / 1000)} seconds.`);
    }
    const pin = String(req.body?.pin || '').trim();
    if (!/^\d{6}$/.test(pin)) throw students.httpError(400, 'Enter the 6-digit PIN from the server terminal.');
    if (!security.verifyPin(pin)) {
      security.notePinFailure(ip);
      db.audit(AUDIT.SECURITY | AUDIT.ADMIN, ip, 'admin-pin-failed', {});
      throw students.httpError(401, 'That PIN is not correct.');
    }
    security.clearPinFailures(ip);
    const session = security.createSession({ kind: SESSION.ADMIN, label: 'admin', data: { caps: CAP.FULL, ip } });
    security.setCookie(res, security.COOKIE_ADMIN, security.signCookie(session.id), ADMIN_SESSION_MS);
    db.audit(AUDIT.ADMIN, 'admin', 'signed-in', { ip });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (req, res) => {
  if (req.admin) security.destroySession(req.admin.id);
  security.clearCookie(res, security.COOKIE_ADMIN);
  res.json({ ok: true });
});

/** Full dashboard restore in one request — used on every load and refresh. */
router.get('/session', (req, res) => {
  if (!req.admin) return res.json({ authenticated: false });
  security.touchSession(req.admin.id);
  const uiRow = db.get('SELECT payload, updated_at FROM admin_state WHERE key = ?', 'console');
  let ui = null;
  try {
    ui = uiRow ? JSON.parse(uiRow.payload) : null;
  } catch {
    ui = null;
  }
  res.json({
    authenticated: true,
    state: ballot.stateInfo(),
    settings: db.allSettings(),
    ui,
    uiUpdatedAt: uiRow ? uiRow.updated_at : null,
    expiresAt: req.admin.expires_at,
  });
});

/** Autosaved console state: open tab, drafts of unsaved forms, filters. */
router.post('/ui-state', requireAdmin, (req, res) => {
  db.run(
    `INSERT INTO admin_state(key, payload, updated_at) VALUES ('console', ?, ?)
     ON CONFLICT(key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    JSON.stringify(req.body || {}),
    Date.now()
  );
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Overview
 * ------------------------------------------------------------------ */
router.get('/overview', requireAdmin, (req, res) => {
  const positions = ballot.listPositions().map((position) => ({
    id: position.id,
    title: position.title,
    description: position.description,
    bitIndex: position.bit_index,
    bitValue: '0x' + (1n << BigInt(position.bit_index)).toString(16).toUpperCase(),
    variableName: position.variable_name || '',
    maxChoices: position.max_choices,
    sortOrder: position.sort_order,
    active: !!(position.flags & 1),
    runners: ballot.listRunners(position.id).map((runner) => ({
      id: runner.id,
      positionId: runner.position_id,
      fullName: runner.full_name,
      course: runner.course,
      yearLevel: runner.year_level,
      partylist: runner.partylist,
      description: runner.description,
      photo: runner.photo,
      active: !!(runner.flags & 1),
      votes: db.get('SELECT COUNT(*) AS n FROM votes WHERE runner_id = ?', runner.id).n,
    })),
  }));

  res.json({
    state: ballot.stateInfo(),
    settings: db.allSettings(),
    positions,
    turnout: ballot.turnout(),
    results: ballot.results(),
    roster: realtime.rosterSnapshot(),
    emailRules: db.all('SELECT * FROM email_rules ORDER BY sort_order, id').map(shapeRule),
    integrity: { chain: security.verifyChain(), filters: students.filterStats(), chainRebuilds: security.chainRebuilds() },
  });
});

/* ------------------------------------------------------------------ *
 * Ballot state
 * ------------------------------------------------------------------ */
router.post('/ballot/:action', requireAdmin, (req, res, next) => {
  try {
    const state = ballot.transition(req.params.action, 'admin');
    realtime.pushState();
    res.json({ ok: true, state });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ *
 * Positions
 * ------------------------------------------------------------------ */
router.get('/positions', requireAdmin, (req, res) => {
  res.json(ballot.listPositions());
});

router.post('/positions', requireAdmin, (req, res, next) => {
  try {
    const created = ballot.createPosition(req.body || {});
    realtime.pushBallotChanged();
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

/** Batch create positions — one textarea, one line per position. */
router.post('/positions/batch', requireAdmin, (req, res, next) => {
  try {
    const rows = Array.isArray(req.body?.positions) ? req.body.positions : [];
    const results = [];
    for (const row of rows) {
      try {
        const created = ballot.createPosition(row);
        results.push({ ok: true, title: created.title, id: created.id });
      } catch (err) {
        results.push({ ok: false, title: norm.clean(row.title, 120), error: err.message });
      }
    }
    realtime.pushBallotChanged();
    res.json({ added: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  } catch (err) {
    next(err);
  }
});

router.patch('/positions/:id', requireAdmin, (req, res, next) => {
  try {
    const updated = ballot.updatePosition(Number(req.params.id), req.body || {});
    realtime.pushBallotChanged();
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/positions/:id', requireAdmin, (req, res, next) => {
  try {
    const result = ballot.deletePosition(Number(req.params.id));
    realtime.pushBallotChanged();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/positions/reorder', requireAdmin, (req, res, next) => {
  try {
    const result = ballot.reorderPositions(req.body?.ids || []);
    realtime.pushBallotChanged();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ *
 * Runners
 * ------------------------------------------------------------------ */
router.get('/runners', requireAdmin, (req, res) => {
  res.json(ballot.listRunners(req.query.positionId ? Number(req.query.positionId) : null));
});

router.post('/runners', requireAdmin, (req, res, next) => {
  try {
    const created = ballot.createRunner(req.body || {});
    realtime.pushBallotChanged();
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

/**
 * Batch add. Accepts either structured rows or pasted lines:
 *   Full Name, Course, Year, Partylist, Description
 */
router.post('/runners/batch', requireAdmin, (req, res, next) => {
  try {
    const positionId = Number(req.body?.positionId);
    let rows = Array.isArray(req.body?.runners) ? req.body.runners : [];
    if (!rows.length && typeof req.body?.text === 'string') {
      rows = req.body.text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const parts = line.split(/\s*[|,;\t]\s*/);
          return {
            positionId,
            fullName: parts[0] || '',
            course: parts[1] || '',
            yearLevel: parts[2] || '',
            partylist: parts[3] || '',
            description: parts.slice(4).join(', ') || '',
          };
        });
    } else {
      rows = rows.map((row) => ({ ...row, positionId: row.positionId || positionId }));
    }
    if (!rows.length) throw students.httpError(400, 'No candidates were provided.');
    const report = ballot.batchAddRunners(rows);
    realtime.pushBallotChanged();
    res.json(report);
  } catch (err) {
    next(err);
  }
});

router.patch('/runners/:id', requireAdmin, (req, res, next) => {
  try {
    const updated = ballot.updateRunner(Number(req.params.id), req.body || {});
    realtime.pushBallotChanged();
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

router.delete('/runners/:id', requireAdmin, (req, res, next) => {
  try {
    const result = ballot.deleteRunner(Number(req.params.id));
    realtime.pushBallotChanged();
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/runners/:id/photo', requireAdmin, (req, res, next) => {
  req.uploadPrefix = 'runner';
  imageUpload.single('photo')(req, res, (err) => {
    if (err) return next(Object.assign(err, { status: 400, expose: true }));
    if (!req.file) return next(students.httpError(400, 'No image was uploaded.'));
    try {
      const relative = `/uploads/${req.file.filename}`;
      const updated = ballot.setRunnerPhoto(Number(req.params.id), relative);
      realtime.pushBallotChanged();
      res.json({ ok: true, photo: relative, runner: updated });
    } catch (e) {
      next(e);
    }
  });
});

/* ------------------------------------------------------------------ *
 * Branding
 * ------------------------------------------------------------------ */
const BRANDING_KEYS = ['system_title', 'system_subtitle', 'allow_self_register', 'require_email_rule', 'allow_abstain'];

router.post('/settings', requireAdmin, (req, res, next) => {
  try {
    const patch = req.body || {};
    for (const key of BRANDING_KEYS) {
      if (patch[key] === undefined) continue;
      const value = key.startsWith('allow_') || key.startsWith('require_') ? (patch[key] ? '1' : '0') : norm.clean(patch[key], 120);
      db.setSetting(key, value);
    }
    db.audit(AUDIT.ADMIN, 'admin', 'settings', patch);
    realtime.pushState();
    res.json({ ok: true, settings: db.allSettings() });
  } catch (err) {
    next(err);
  }
});

router.post('/logo', requireAdmin, (req, res, next) => {
  req.uploadPrefix = 'logo';
  imageUpload.single('logo')(req, res, (err) => {
    if (err) return next(Object.assign(err, { status: 400, expose: true }));
    if (!req.file) return next(students.httpError(400, 'No image was uploaded.'));
    const previous = db.getSetting('logo_path', '');
    const relative = `/uploads/${req.file.filename}`;
    db.setSetting('logo_path', relative);
    if (previous && previous.startsWith('/uploads/')) {
      fs.unlink(path.join(UPLOAD_DIR, path.basename(previous)), () => {});
    }
    realtime.pushState();
    res.json({ ok: true, logo: relative });
  });
});

router.delete('/logo', requireAdmin, (req, res) => {
  const previous = db.getSetting('logo_path', '');
  db.setSetting('logo_path', '');
  if (previous && previous.startsWith('/uploads/')) {
    fs.unlink(path.join(UPLOAD_DIR, path.basename(previous)), () => {});
  }
  realtime.pushState();
  res.json({ ok: true, logo: '' });
});

/* ------------------------------------------------------------------ *
 * Email format rules
 * ------------------------------------------------------------------ */
function shapeRule(row) {
  let tokens = [];
  try {
    tokens = JSON.parse(row.tokens);
  } catch {
    tokens = [];
  }
  return {
    id: row.id,
    label: row.label,
    tokens,
    // Older rules predate the notation column; render it from their tokens so
    // every rule is editable as text regardless of when it was created.
    notation: row.notation || emailRules.tokensToNotation(tokens),
    pattern: row.pattern,
    sample: row.sample,
    enabled: !!(row.flags & 1),
    summary: emailRules.describeTokens(tokens),
    sortOrder: row.sort_order,
  };
}

/** Resolve whichever form the client sent into a token list. */
function tokensFromBody(body, fallback) {
  if (typeof body?.notation === 'string' && body.notation.trim()) return emailRules.parsePattern(body.notation);
  if (Array.isArray(body?.tokens)) return body.tokens;
  if (typeof body?.sample === 'string' && body.sample.trim()) return emailRules.inferTokens(body.sample);
  if (fallback) return fallback;
  throw students.httpError(400, 'Type a format, for example: string.decimal(6)@laoag.sti.edu.ph');
}

router.get('/email-rules', requireAdmin, (req, res) => {
  res.json(db.all('SELECT * FROM email_rules ORDER BY sort_order, id').map(shapeRule));
});

/** The keyword vocabulary, so the console never hard-codes its own copy. */
router.get('/email-rules/vocabulary', requireAdmin, (req, res) => {
  res.json({
    types: Object.entries(emailRules.VOCAB).map(([keyword, spec]) => ({
      keyword,
      label: spec.label,
      hint: spec.hint,
      regex: spec.regex,
    })),
    examples: [
      { notation: 'string.decimal(6)@laoag.sti.edu.ph', matches: 'cruz.362890@laoag.sti.edu.ph' },
      { notation: 'string.alnum@laoag.sti.edu.ph', matches: 'cruz.angelo123@laoag.sti.edu.ph' },
      { notation: 'string.alnum.decimal@gmail.com', matches: 'cruz.angelo123.99@gmail.com' },
    ],
  });
});

/** Compile the typed notation — used live as the admin types. */
router.post('/email-rules/parse', requireAdmin, (req, res, next) => {
  try {
    const tokens = emailRules.parsePattern(req.body?.notation);
    res.json({
      tokens,
      notation: emailRules.tokensToNotation(tokens),
      pattern: emailRules.compileTokens(tokens),
      summary: emailRules.describeTokens(tokens),
    });
  } catch (err) {
    next(Object.assign(err, { status: err.status || 400, expose: true }));
  }
});

/** Turn one example address into notation the admin can then edit. */
router.post('/email-rules/infer', requireAdmin, (req, res, next) => {
  try {
    const tokens = emailRules.inferTokens(req.body?.sample);
    res.json({
      tokens,
      notation: emailRules.tokensToNotation(tokens),
      pattern: emailRules.compileTokens(tokens),
      summary: emailRules.describeTokens(tokens),
    });
  } catch (err) {
    next(Object.assign(err, { status: err.status || 400, expose: true }));
  }
});

/** Live "does this address pass?" check, with a fix when it does not. */
router.post('/email-rules/test', requireAdmin, (req, res, next) => {
  try {
    const tokens = tokensFromBody(req.body);
    const pattern = emailRules.compileTokens(tokens);
    const samples = Array.isArray(req.body?.samples) ? req.body.samples : [req.body?.sample].filter(Boolean);
    const regex = new RegExp(pattern, 'i');
    const results = samples.map((sample) => {
      const value = String(sample).trim();
      const ok = regex.test(value);
      // A bare "rejected" is useless; say which part refused it and what fits.
      return ok ? { sample: value, ok } : { sample: value, ok, suggestion: emailRules.suggestFix(tokens, value) };
    });
    res.json({ pattern, notation: emailRules.tokensToNotation(tokens), summary: emailRules.describeTokens(tokens), results });
  } catch (err) {
    next(Object.assign(err, { status: err.status || 400, expose: true }));
  }
});

router.post('/email-rules', requireAdmin, (req, res, next) => {
  try {
    const tokens = tokensFromBody(req.body);
    const pattern = emailRules.compileTokens(tokens);
    const notation = emailRules.tokensToNotation(tokens);
    const now = Date.now();
    const order = db.get('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM email_rules').n || 0;
    const result = db.run(
      `INSERT INTO email_rules(label, tokens, notation, pattern, sample, flags, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      norm.clean(req.body?.label, 80) || 'School email format',
      JSON.stringify(tokens),
      notation,
      pattern,
      norm.clean(req.body?.sample, 254),
      req.body?.enabled === false ? 0 : 1,
      order,
      now,
      now
    );
    db.audit(AUDIT.ADMIN, 'admin', 'email-rule:create', { pattern });
    res.status(201).json(shapeRule(db.get('SELECT * FROM email_rules WHERE id = ?', result.lastInsertRowid)));
  } catch (err) {
    next(Object.assign(err, { status: err.status || 400, expose: true }));
  }
});

router.patch('/email-rules/:id', requireAdmin, (req, res, next) => {
  try {
    const row = db.get('SELECT * FROM email_rules WHERE id = ?', Number(req.params.id));
    if (!row) throw students.httpError(404, 'Rule not found.');
    const tokens = tokensFromBody(req.body, JSON.parse(row.tokens));
    const pattern = emailRules.compileTokens(tokens);
    db.run(
      `UPDATE email_rules SET label = ?, tokens = ?, notation = ?, pattern = ?, sample = ?, flags = ?, updated_at = ? WHERE id = ?`,
      req.body?.label != null ? norm.clean(req.body.label, 80) : row.label,
      JSON.stringify(tokens),
      emailRules.tokensToNotation(tokens),
      pattern,
      req.body?.sample != null ? norm.clean(req.body.sample, 254) : row.sample,
      req.body?.enabled != null ? (req.body.enabled ? 1 : 0) : row.flags,
      Date.now(),
      row.id
    );
    res.json(shapeRule(db.get('SELECT * FROM email_rules WHERE id = ?', row.id)));
  } catch (err) {
    next(Object.assign(err, { status: err.status || 400, expose: true }));
  }
});

router.delete('/email-rules/:id', requireAdmin, (req, res) => {
  db.run('DELETE FROM email_rules WHERE id = ?', Number(req.params.id));
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ *
 * Students
 * ------------------------------------------------------------------ */
router.get('/students', requireAdmin, (req, res) => {
  const query = String(req.query.q || '').trim().toLowerCase();
  const rows = db.all('SELECT * FROM students ORDER BY full_name COLLATE NOCASE');
  const filtered = query
    ? rows.filter(
        (row) =>
          row.full_name.toLowerCase().includes(query) ||
          row.student_no.toLowerCase().includes(query) ||
          row.email.toLowerCase().includes(query)
      )
    : rows;
  res.json(
    filtered.map((row) => ({
      ...students.publicProfile(row),
      suspended: bits.has(row.flags, ACCOUNT.SUSPENDED),
      positionsVoted: new bits.BitMask(row.voted_mask).count(),
      createdAt: row.created_at,
    }))
  );
});

router.post('/students', requireAdmin, (req, res, next) => {
  try {
    const outcome = students.upsertImported(req.body || {});
    if (outcome.status === 'skipped') throw students.httpError(409, outcome.reason);
    realtime.pushRoster();
    res.status(201).json(outcome);
  } catch (err) {
    next(err);
  }
});

router.post('/students/:id/suspend', requireAdmin, (req, res, next) => {
  try {
    const updated = students.setSuspended(Number(req.params.id), !!req.body?.suspended);
    if (!updated) throw students.httpError(404, 'Student not found.');
    if (req.body?.suspended) realtime.disconnectStudent(Number(req.params.id));
    realtime.pushRoster();
    res.json(students.publicProfile(updated));
  } catch (err) {
    next(err);
  }
});

/** Reset a student's password so they can sign in again (they set a new one). */
router.post('/students/:id/reset-password', requireAdmin, (req, res, next) => {
  try {
    const password = String(req.body?.password || '');
    const problem = security.passwordProblem(password);
    if (problem) throw students.httpError(400, problem);
    const row = students.getById(Number(req.params.id));
    if (!row) throw students.httpError(404, 'Student not found.');
    db.run(
      'UPDATE students SET password_hash = ?, flags = ?, updated_at = ? WHERE id = ?',
      security.hashPassword(password),
      bits.add(row.flags, ACCOUNT.PASSWORD_SET),
      Date.now(),
      row.id
    );
    db.run('DELETE FROM sessions WHERE student_id = ?', row.id);
    db.audit(AUDIT.ADMIN | AUDIT.SECURITY, 'admin', row.student_no, 'password-reset');
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ *
 * Import
 * ------------------------------------------------------------------ */
router.post('/import/preview', requireAdmin, (req, res, next) => {
  fileUpload.single('file')(req, res, (err) => {
    if (err) return next(Object.assign(err, { status: 400, expose: true }));
    try {
      if (!req.file) throw students.httpError(400, 'No file was uploaded.');
      const name = (req.file.originalname || '').toLowerCase();

      if (name.endsWith('.db') || name.endsWith('.sqlite') || name.endsWith('.sqlite3')) {
        const summary = importer.inspectDatabase(req.file.path);
        return res.json({ kind: 'database', file: req.file.filename, originalName: req.file.originalname, summary });
      }

      const text = fs.readFileSync(req.file.path, 'utf8');
      const parsed = importer.classify(text);
      fs.unlink(req.file.path, () => {});

      // A ballot sheet previews as a position mapping, not as flat rows: the
      // admin confirms the label for each variable before anything is created.
      if (parsed.kind === 'ballot') {
        return res.json({
          kind: 'ballot',
          layout: parsed.layout,
          headers: parsed.headers,
          warnings: parsed.warnings,
          positions: parsed.positions,
          positionCount: parsed.positionCount,
          total: parsed.total,
        });
      }

      res.json({
        kind: parsed.kind,
        headers: parsed.headers,
        warnings: parsed.warnings,
        total: parsed.rows.length,
        preview: parsed.rows.slice(0, 25),
        rows: parsed.rows,
      });
    } catch (e) {
      if (req.file) fs.unlink(req.file.path, () => {});
      next(e);
    }
  });
});

router.post('/import/apply', requireAdmin, (req, res, next) => {
  try {
    const kind = String(req.body?.kind || '');
    // A ballot import arrives as the admin-confirmed position mapping; the other
    // kinds arrive as flat rows.
    const rows = Array.isArray(req.body?.positions) && kind === 'ballot' ? req.body.positions : Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (!rows.length) throw students.httpError(400, 'There is nothing to import.');
    const report = importer.apply(kind, rows, { createMissingPositions: req.body?.createMissingPositions !== false });
    realtime.pushBallotChanged();
    realtime.pushRoster();
    res.json({ ok: true, kind, report });
  } catch (err) {
    next(err);
  }
});

/** Swap in an uploaded .db (a backup is taken of the current one first). */
router.post('/import/database', requireAdmin, (req, res, next) => {
  try {
    const file = String(req.body?.file || '');
    if (!/^[a-f0-9]+$/i.test(file)) throw students.httpError(400, 'Upload the database file again.');
    const filePath = path.join(DATA_DIR, 'tmp', file);
    if (!fs.existsSync(filePath)) throw students.httpError(400, 'That upload has expired. Please upload the file again.');
    const result = importer.replaceDatabase(filePath);
    fs.unlink(filePath, () => {});

    // The restored database carries its own sessions table, so the admin who
    // just pressed the button no longer exists in it. Re-issue their session
    // immediately — being logged out by your own restore is not acceptable
    // mid-election.
    const session = security.createSession({ kind: SESSION.ADMIN, label: 'admin', data: { caps: CAP.FULL, restored: true } });
    security.setCookie(res, security.COOKIE_ADMIN, security.signCookie(session.id), ADMIN_SESSION_MS);

    realtime.pushState();
    realtime.pushBallotChanged();
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ *
 * Export
 * ------------------------------------------------------------------ */
router.get('/export', requireAdmin, async (req, res, next) => {
  try {
    const formats = String(req.query.formats || 'csv,sql,xlsx').toLowerCase();
    let mask = 0;
    if (formats.includes('csv')) mask = bits.add(mask, EXPORT.CSV);
    if (formats.includes('sql')) mask = bits.add(mask, EXPORT.SQL);
    if (formats.includes('xlsx') || formats.includes('excel')) mask = bits.add(mask, EXPORT.XLSX);
    if (req.query.charts !== '0') mask = bits.add(mask, EXPORT.CHARTS);
    if (!bits.hasAny(mask, EXPORT.CSV | EXPORT.SQL | EXPORT.XLSX)) {
      throw students.httpError(400, 'Choose at least one export format.');
    }

    const artifact = await exporter.bundle(mask, { includeVoterIdentity: req.query.identity === '1' });
    db.audit(AUDIT.EXPORT, 'admin', artifact.filename, { mask, flags: bits.describe(mask, EXPORT) });
    res.setHeader('Content-Type', artifact.mime);
    res.setHeader('Content-Disposition', `attachment; filename="${artifact.filename}"`);
    res.setHeader('Content-Length', artifact.buffer.length);
    res.end(artifact.buffer);
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ *
 * Integrity / maintenance
 * ------------------------------------------------------------------ */
router.get('/integrity', requireAdmin, (req, res) => {
  res.json({
    chain: security.verifyChain(),
    chainRebuilds: security.chainRebuilds(),
    filters: students.filterStats(),
    duplicateStudentKeys: db.all('SELECT student_key, COUNT(*) AS n FROM students GROUP BY student_key HAVING n > 1'),
    duplicateEmails: db.all('SELECT email_key, COUNT(*) AS n FROM students GROUP BY email_key HAVING n > 1'),
    doubleVotes: db.all(
      `SELECT student_id, position_id, COUNT(*) AS n FROM votes
       GROUP BY student_id, position_id HAVING n > (SELECT max_choices FROM positions WHERE id = position_id)`
    ),
  });
});

router.get('/audit', requireAdmin, (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  res.json(
    db.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit).map((row) => ({
      id: row.id,
      at: row.at,
      events: bits.describe(row.event_flags, AUDIT),
      actor: row.actor,
      subject: row.subject,
      detail: row.detail,
    }))
  );
});

router.post('/backup', requireAdmin, (req, res, next) => {
  try {
    const file = db.backup('manual');
    res.json({ ok: true, file: path.basename(file) });
  } catch (err) {
    next(err);
  }
});

/**
 * Clear every vote so the system can be tested again.
 *
 * Allowed at any time INCLUDING while voting is live: that is precisely when a
 * test run needs resetting, and refusing here is what made this unusable. The
 * protection is the typed confirmation, an automatic backup, and the audit log.
 */
router.post('/reset-votes', requireAdmin, (req, res, next) => {
  try {
    if (String(req.body?.confirm || '') !== 'RESET VOTES') {
      throw students.httpError(400, 'Type RESET VOTES to confirm.');
    }
    const backupPath = db.backup('pre-reset');
    const result = ballot.clearAllVotes();
    realtime.pushVotesReset(null);
    res.json({ ok: true, ...result, backup: path.basename(backupPath), wasLive: ballot.stateInfo().votingAllowed });
  } catch (err) {
    next(err);
  }
});

/** Clear one student's ballot so that account can vote again. */
router.post('/students/:id/reset-vote', requireAdmin, (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const result = ballot.clearVotesFor(id);
    realtime.pushVotesReset([id]);
    res.json({ ok: true, ...result });
  } catch (err) {
    next(err);
  }
});

module.exports = { router, requireAdmin };
