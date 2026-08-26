'use strict';
/**
 * auth.js — voter registration, login, session restore, profile.
 *
 * The session-restore endpoint (`GET /api/session`) is what makes an accidental
 * refresh or a closed tab a non-event: it returns identity, ballot, saved draft
 * and receipt in one call, so the page rebuilds itself exactly where it was.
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
const realtime = require('../realtime');
const { SESSION, ACCOUNT, AUDIT } = require('../flags');
const { UPLOAD_DIR, MAX_UPLOAD_BYTES, STATION_RESET_MS } = require('../config');

const router = express.Router();

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = (path.extname(file.originalname || '') || '.png').toLowerCase().slice(0, 5);
      cb(null, `avatar-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const ok = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.mimetype);
    cb(ok ? null : new Error('Only PNG, JPG, WEBP or GIF images are allowed.'), ok);
  },
});

/** Branding + rules the login screen needs before anyone is authenticated. */
router.get('/public-config', (req, res) => {
  const settings = db.allSettings();
  res.json({
    title: settings.system_title || 'STI Voting System',
    subtitle: settings.system_subtitle || '',
    logo: settings.logo_path || '',
    allowSelfRegister: settings.allow_self_register === '1',
    allowAbstain: settings.allow_abstain === '1',
    emailRules: students.enabledEmailRules().map((rule) => ({ id: rule.id, label: rule.label })),
    state: ballot.stateInfo(),
    stationResetMs: STATION_RESET_MS,
  });
});

router.post('/register', (req, res, next) => {
  try {
    const student = students.register(req.body || {});
    const session = security.createSession({ kind: SESSION.VOTER, studentId: student.id, label: student.student_no });
    security.setCookie(res, security.COOKIE_VOTER, security.signCookie(session.id), 12 * 60 * 60 * 1000);
    realtime.pushRoster();
    res.status(201).json({ ok: true, student: students.publicProfile(student) });
  } catch (err) {
    next(err);
  }
});

router.post('/login', (req, res, next) => {
  try {
    const student = students.login({ studentNo: req.body?.studentNo, password: req.body?.password });
    const session = security.createSession({ kind: SESSION.VOTER, studentId: student.id, label: student.student_no });
    security.setCookie(res, security.COOKIE_VOTER, security.signCookie(session.id), 12 * 60 * 60 * 1000);
    realtime.pushRoster();
    res.json({ ok: true, student: students.publicProfile(student) });
  } catch (err) {
    next(err);
  }
});

router.post('/logout', (req, res) => {
  if (req.session) security.destroySession(req.session.id);
  security.clearCookie(res, security.COOKIE_VOTER);
  realtime.pushRoster();
  res.json({ ok: true });
});

/**
 * Everything the ballot page needs to rebuild itself after a refresh, a crash,
 * or the tab being closed and reopened.
 */
router.get('/session', (req, res) => {
  if (!req.student) return res.json({ authenticated: false, state: ballot.stateInfo() });
  security.touchSession(req.session.id);

  const student = req.student;
  const payload = ballot.ballotPayload(student);
  const draft = ballot.loadDraft(student.id);
  const receipt = ballot.receiptFor(student.id);

  res.json({
    authenticated: true,
    student: students.publicProfile(student),
    state: ballot.stateInfo(),
    ballot: payload,
    draft: draft ? draft.payload : null,
    draftUpdatedAt: draft ? draft.updatedAt : null,
    receipt,
    hasVoted: bits.has(student.flags, ACCOUNT.VOTED_ALL),
    stationResetMs: STATION_RESET_MS,
  });
});

router.post('/profile/theme', requireVoter, (req, res) => {
  const theme = students.setTheme(req.student.id, req.body?.theme);
  res.json({ ok: true, theme });
});

router.post('/profile/avatar', requireVoter, (req, res, next) => {
  upload.single('avatar')(req, res, (err) => {
    if (err) return next(Object.assign(err, { status: 400, expose: true }));
    if (!req.file) return next(students.httpError(400, 'No image was uploaded.'));
    const previous = req.student.avatar;
    const relative = `/uploads/${req.file.filename}`;
    students.setAvatar(req.student.id, relative);
    if (previous && previous.startsWith('/uploads/')) {
      fs.unlink(path.join(UPLOAD_DIR, path.basename(previous)), () => {});
    }
    db.audit(AUDIT.AUTH, req.student.student_no, 'avatar', { file: relative });
    realtime.pushRoster();
    res.json({ ok: true, avatar: relative });
  });
});

router.delete('/profile/avatar', requireVoter, (req, res) => {
  const previous = req.student.avatar;
  students.setAvatar(req.student.id, '');
  if (previous && previous.startsWith('/uploads/')) {
    fs.unlink(path.join(UPLOAD_DIR, path.basename(previous)), () => {});
  }
  realtime.pushRoster();
  res.json({ ok: true, avatar: '' });
});

function requireVoter(req, res, next) {
  if (!req.student) return next(students.httpError(401, 'Please sign in again.'));
  next();
}

module.exports = { router, requireVoter };
