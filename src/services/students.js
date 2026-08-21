'use strict';
/**
 * students.js — accounts.
 *
 * Duplicate prevention is layered:
 *   1. Bloom filter (bitwise, in memory)  — instant "definitely new" answer.
 *   2. SELECT on the normalised key       — authoritative check.
 *   3. UNIQUE index inside a transaction  — the guarantee. Even two simultaneous
 *      registrations of the same student number cannot both commit.
 */
const db = require('../db');
const bits = require('../bitwise');
const norm = require('../normalize');
const security = require('../security');
const emailRules = require('../emailrules');
const { ACCOUNT, AUDIT } = require('../flags');

/* ---- Bloom filters over existing identities ------------------------ */
const idFilter = new bits.BloomFilter(1 << 17, 4);
const emailFilter = new bits.BloomFilter(1 << 17, 4);

function primeFilters() {
  idFilter.reset();
  emailFilter.reset();
  for (const row of db.all('SELECT student_key, email_key FROM students')) {
    idFilter.add(row.student_key);
    emailFilter.add(row.email_key);
  }
}

function filterStats() {
  return { studentIds: idFilter.stats(), emails: emailFilter.stats() };
}

/**
 * @returns {null|'student_no'|'email'} which field collides, if any.
 * The Bloom filter can only skip work; anything it flags is confirmed in SQL.
 */
function findDuplicate(studentKey, emailKey, exceptId = null) {
  if (idFilter.mightContain(studentKey)) {
    const row = db.get('SELECT id FROM students WHERE student_key = ?', studentKey);
    if (row && row.id !== exceptId) return 'student_no';
  }
  if (emailFilter.mightContain(emailKey)) {
    const row = db.get('SELECT id FROM students WHERE email_key = ?', emailKey);
    if (row && row.id !== exceptId) return 'email';
  }
  return null;
}

function enabledEmailRules() {
  return db.all('SELECT id, label, pattern, flags FROM email_rules WHERE (flags & 1) = 1 ORDER BY sort_order, id');
}

/* ---- Registration -------------------------------------------------- */
function register({ studentNo, email, fullName, password, course = '', yearLevel = '' }) {
  const student_no = norm.clean(studentNo, 40);
  const student_key = norm.studentKey(student_no);
  const emailRaw = norm.clean(email, 254);
  const email_key = norm.emailKey(emailRaw);
  const full_name = norm.clean(fullName, 120);

  if (!student_key) throw httpError(400, 'Student ID number is required.', 'student_no');
  if (student_key.length < 4) throw httpError(400, 'That student ID number looks too short.', 'student_no');
  if (!full_name || full_name.length < 2) throw httpError(400, 'Full name is required.', 'full_name');
  if (!email_key) throw httpError(400, 'School email is required.', 'email');

  const pwProblem = security.passwordProblem(password);
  if (pwProblem) throw httpError(400, pwProblem, 'password');

  if (db.getSetting('allow_self_register', '1') !== '1') {
    throw httpError(403, 'Registration is closed. Ask the administrator to add your account.', 'form');
  }

  if (db.getSetting('require_email_rule', '1') === '1') {
    const verdict = emailRules.matchEmail(emailRaw, enabledEmailRules());
    if (!verdict.ok) throw httpError(400, verdict.reason, 'email');
  } else if (!emailRules.looksLikeEmail(emailRaw)) {
    throw httpError(400, 'That does not look like an email address.', 'email');
  }

  const dup = findDuplicate(student_key, email_key);
  if (dup === 'student_no') throw httpError(409, 'An account already exists for that student ID number.', 'student_no');
  if (dup === 'email') throw httpError(409, 'An account already exists for that school email.', 'email');

  const now = Date.now();
  const flags = ACCOUNT.ACTIVE | ACCOUNT.EMAIL_OK | ACCOUNT.PASSWORD_SET;

  let studentId;
  try {
    studentId = db.tx(() => {
      // Re-check inside the transaction: two tabs submitting at once both land here.
      const clash = db.get('SELECT id FROM students WHERE student_key = ? OR email_key = ?', student_key, email_key);
      if (clash) throw httpError(409, 'An account already exists with those details.', 'student_no');
      const res = db.run(
        `INSERT INTO students(student_no, student_key, email, email_key, full_name, password_hash,
                              course, year_level, flags, voted_mask, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '00', ?, ?)`,
        student_no,
        student_key,
        emailRaw,
        email_key,
        full_name,
        security.hashPassword(password),
        norm.clean(course, 80),
        norm.clean(yearLevel, 40),
        flags,
        now,
        now
      );
      return res.lastInsertRowid;
    });
  } catch (err) {
    // UNIQUE index is the last line of defence and it is allowed to win.
    if (String(err.message || '').includes('UNIQUE')) {
      throw httpError(409, 'An account already exists with those details.', 'student_no');
    }
    throw err;
  }

  idFilter.add(student_key);
  emailFilter.add(email_key);
  db.audit(AUDIT.REGISTER, student_no, full_name, { email: emailRaw });
  return getById(studentId);
}

/* ---- Login --------------------------------------------------------- */
function login({ studentNo, password }) {
  const student_key = norm.studentKey(studentNo);
  if (!student_key) throw httpError(400, 'Student ID number is required.', 'student_no');

  const lock = security.loginLockRemaining(student_key);
  if (lock > 0) {
    throw httpError(429, `Too many attempts. Try again in ${Math.ceil(lock / 1000)} seconds.`, 'form');
  }

  const row = db.get('SELECT * FROM students WHERE student_key = ?', student_key);
  const ok = row && security.verifyPassword(password, row.password_hash);
  if (!ok) {
    security.noteLoginFailure(student_key);
    db.audit(AUDIT.AUTH | AUDIT.SECURITY, student_key, 'login-failed', {});
    throw httpError(401, 'Student ID number or password is incorrect.', 'form');
  }
  if (bits.has(row.flags, ACCOUNT.SUSPENDED)) {
    throw httpError(403, 'This account has been suspended by the administrator.', 'form');
  }
  if (!bits.has(row.flags, ACCOUNT.ACTIVE)) {
    throw httpError(403, 'This account is not active yet.', 'form');
  }

  security.clearLoginFailures(student_key);
  db.run('UPDATE students SET last_seen_at = ? WHERE id = ?', Date.now(), row.id);
  db.audit(AUDIT.AUTH, row.student_no, 'login', {});
  return row;
}

/* ---- Reads / updates ----------------------------------------------- */
function getById(id) {
  return db.get('SELECT * FROM students WHERE id = ?', id) || null;
}

function publicProfile(row) {
  if (!row) return null;
  return {
    id: row.id,
    studentNo: row.student_no,
    email: row.email,
    fullName: row.full_name,
    course: row.course,
    yearLevel: row.year_level,
    avatar: row.avatar || '',
    theme: row.theme || 'light',
    flags: row.flags,
    flagNames: bits.describe(row.flags, ACCOUNT),
    votedMask: row.voted_mask,
    hasVoted: bits.has(row.flags, ACCOUNT.VOTED_ALL),
  };
}

function setTheme(studentId, theme) {
  const value = theme === 'dark' ? 'dark' : 'light';
  db.run('UPDATE students SET theme = ?, updated_at = ? WHERE id = ?', value, Date.now(), studentId);
  return value;
}

function setAvatar(studentId, relativePath) {
  db.run('UPDATE students SET avatar = ?, updated_at = ? WHERE id = ?', relativePath, Date.now(), studentId);
}

/** Admin-side creation (import / manual add). Password optional. */
function upsertImported({ studentNo, email, fullName, course = '', yearLevel = '', password = null }) {
  const student_no = norm.clean(studentNo, 40);
  const student_key = norm.studentKey(student_no);
  const emailRaw = norm.clean(email, 254);
  const email_key = norm.emailKey(emailRaw);
  const full_name = norm.clean(fullName, 120);
  if (!student_key) return { status: 'skipped', reason: 'missing student number' };
  if (!full_name) return { status: 'skipped', reason: 'missing full name' };
  if (!email_key) return { status: 'skipped', reason: 'missing email' };

  const now = Date.now();
  const existing = db.get('SELECT * FROM students WHERE student_key = ?', student_key);
  if (existing) {
    const emailOwner = db.get('SELECT id FROM students WHERE email_key = ?', email_key);
    if (emailOwner && emailOwner.id !== existing.id) {
      return { status: 'skipped', reason: `email already used by another account (${emailRaw})` };
    }
    db.run(
      `UPDATE students SET student_no = ?, email = ?, email_key = ?, full_name = ?,
              course = ?, year_level = ?, updated_at = ? WHERE id = ?`,
      student_no,
      emailRaw,
      email_key,
      full_name,
      norm.clean(course, 80),
      norm.clean(yearLevel, 40),
      now,
      existing.id
    );
    emailFilter.add(email_key);
    return { status: 'updated', id: existing.id };
  }

  if (db.get('SELECT id FROM students WHERE email_key = ?', email_key)) {
    return { status: 'skipped', reason: `duplicate email ${emailRaw}` };
  }

  let flags = ACCOUNT.ACTIVE | ACCOUNT.EMAIL_OK | ACCOUNT.IMPORTED;
  let hash = null;
  if (password) {
    hash = security.hashPassword(password);
    flags = bits.add(flags, ACCOUNT.PASSWORD_SET);
  }
  const res = db.run(
    `INSERT INTO students(student_no, student_key, email, email_key, full_name, password_hash,
                          course, year_level, flags, voted_mask, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '00', ?, ?)`,
    student_no,
    student_key,
    emailRaw,
    email_key,
    full_name,
    hash,
    norm.clean(course, 80),
    norm.clean(yearLevel, 40),
    flags,
    now,
    now
  );
  idFilter.add(student_key);
  emailFilter.add(email_key);
  return { status: 'created', id: res.lastInsertRowid };
}

function setSuspended(studentId, suspended) {
  const row = getById(studentId);
  if (!row) return null;
  const flags = bits.set(row.flags, ACCOUNT.SUSPENDED, !!suspended);
  db.run('UPDATE students SET flags = ?, updated_at = ? WHERE id = ?', flags, Date.now(), studentId);
  if (suspended) db.run('DELETE FROM sessions WHERE student_id = ?', studentId);
  db.audit(AUDIT.ADMIN, 'admin', row.student_no, { suspended: !!suspended });
  return getById(studentId);
}

function httpError(status, message, field) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  err.expose = true;
  return err;
}

module.exports = {
  primeFilters,
  filterStats,
  findDuplicate,
  register,
  login,
  getById,
  publicProfile,
  setTheme,
  setAvatar,
  upsertImported,
  setSuspended,
  enabledEmailRules,
  httpError,
};
