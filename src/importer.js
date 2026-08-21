'use strict';
/**
 * importer.js — the "Load DB / CSV" path.
 *
 * CSV files are parsed, auto-classified (students / positions / candidates) and
 * returned as a preview. Nothing is written until the admin confirms, and every
 * imported row keeps the same duplicate rules as a self-registration.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const db = require('./db');
const students = require('./services/students');
const ballot = require('./services/ballot');
const norm = require('./normalize');
const { AUDIT } = require('./flags');
const { DB_FILE, BACKUP_DIR } = require('./config');

/* ------------------------------------------------------------------ *
 * CSV parsing (RFC 4180 with the usual real-world tolerance)
 * ------------------------------------------------------------------ */
function parseCsv(text) {
  const input = String(text || '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;

  // Sniff the delimiter from the header line: comma, semicolon or tab.
  const firstLine = input.slice(0, input.indexOf('\n') === -1 ? input.length : input.indexOf('\n'));
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuote = false;
  for (const ch of firstLine) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && counts[ch] !== undefined) counts[ch] += 1;
  }
  const delimiter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][1] > 0 ? Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0] : ',';

  while (i < input.length) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      i++;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      i++;
      continue;
    }
    if (ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  if (field.length || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
}

const headerKey = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Find the first header whose normalised name matches one of `names`. */
function pick(headers, names) {
  for (const name of names) {
    const index = headers.indexOf(headerKey(name));
    if (index >= 0) return index;
  }
  return -1;
}

const FIELDS = {
  studentNo: ['studentno', 'studentnumber', 'studentid', 'idnumber', 'id', 'srcode', 'studentidnumber'],
  fullName: ['fullname', 'name', 'studentname', 'completename', 'candidate', 'candidatename', 'runner', 'runnername'],
  email: ['email', 'schoolemail', 'studentemail', 'emailaddress'],
  course: ['course', 'program', 'strand', 'department'],
  yearLevel: ['year', 'yearlevel', 'level', 'grade'],
  position: ['position', 'positiontitle', 'runningfor', 'post'],
  partylist: ['partylist', 'party', 'affiliation'],
  description: ['description', 'platform', 'bio', 'details', 'about'],
  photo: ['photo', 'image', 'picture', 'avatar', 'imageurl'],
  seats: ['seats', 'maxchoices', 'winners', 'slots'],
  title: ['title', 'positiontitle', 'position', 'name'],
};

/* ------------------------------------------------------------------ *
 * Position variable names -> human labels
 * ------------------------------------------------------------------ */
/**
 * Spreadsheets carry machine-ish variable names in their headers
 * (PRES, VICE_PRESIDENT, senatorCandidate). Voters must never see those, so a
 * readable label is suggested for every one -- and the admin can overwrite it
 * before anything is created.
 */
const ABBREVIATIONS = {
  PRES: 'President',
  PRESIDENT: 'President',
  VP: 'Vice President',
  VPRES: 'Vice President',
  VICEPRES: 'Vice President',
  VICEPRESIDENT: 'Vice President',
  SEC: 'Secretary',
  SECRETARY: 'Secretary',
  ASSTSEC: 'Assistant Secretary',
  ASSISTANTSECRETARY: 'Assistant Secretary',
  TREAS: 'Treasurer',
  TREASURER: 'Treasurer',
  AUD: 'Auditor',
  AUDITOR: 'Auditor',
  PIO: 'Public Information Officer',
  BUSMGR: 'Business Manager',
  BUSINESSMANAGER: 'Business Manager',
  SGT: 'Sergeant at Arms',
  SGTATARMS: 'Sergeant at Arms',
  SERGEANTATARMS: 'Sergeant at Arms',
  REP: 'Representative',
  REPRESENTATIVE: 'Representative',
  SEN: 'Senator',
  SENATOR: 'Senator',
  GOV: 'Governor',
  GOVERNOR: 'Governor',
  MUSE: 'Muse',
  ESCORT: 'Escort',
  YEARREP: 'Year Representative',
  COUNCILOR: 'Councilor',
  COUNCILLOR: 'Councillor',
};

const TITLE_EXCEPTIONS = new Set(['at', 'of', 'the', 'and', 'for', 'to', 'in']);

/** "VICE_PRESIDENT" / "vicePresident" / "vp" -> "Vice President" */
function labelForVariable(variable) {
  const raw = String(variable || '').trim();
  if (!raw) return '';

  const compact = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (ABBREVIATIONS[compact]) return ABBREVIATIONS[compact];

  const words = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase -> camel Case
    .replace(/[_\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ');

  // A single word that is a known abbreviation still wins.
  const expanded = words.map((word) => {
    const key = word.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return ABBREVIATIONS[key] || word;
  });

  return expanded
    .join(' ')
    .split(' ')
    .map((word, i) => {
      const lower = word.toLowerCase();
      if (i > 0 && TITLE_EXCEPTIONS.has(lower)) return lower;
      // Course codes and acronyms stay shouted: BSIT, BSCS, PIO, II, 12.
      if (/^[A-Z0-9]{1,6}$/.test(word)) return word;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(' ')
    .replace(/([A-Za-z])(\d)/g, '$1 $2') // GRADE12 -> Grade 12
    .slice(0, 120);
}

/**
 * Decide what a CSV is, and normalise its rows.
 * @returns {{kind:'students'|'positions'|'runners', headers:string[], rows:object[], warnings:string[]}}
 */
function classify(text) {
  const table = parseCsv(text);
  if (table.length < 2) throw students.httpError(400, 'That CSV has no data rows.');
  const rawHeaders = table[0].map((h) => String(h).trim());
  const headers = rawHeaders.map(headerKey);
  const body = table.slice(1);
  const warnings = [];

  const idxEmail = pick(headers, FIELDS.email);
  const idxStudentNo = pick(headers, FIELDS.studentNo);
  const idxPosition = pick(headers, FIELDS.position);
  const idxName = pick(headers, FIELDS.fullName);
  const idxCourse = pick(headers, FIELDS.course);
  const idxYear = pick(headers, FIELDS.yearLevel);
  const idxParty = pick(headers, FIELDS.partylist);
  const idxDesc = pick(headers, FIELDS.description);
  const idxPhoto = pick(headers, FIELDS.photo);
  const idxSeats = pick(headers, FIELDS.seats);

  const cell = (row, index) => (index >= 0 ? String(row[index] ?? '').trim() : '');

  // Students look like: student number + email. Candidates look like: position + name.
  if (idxEmail >= 0 && idxStudentNo >= 0) {
    if (idxName < 0) warnings.push('No "Full Name" column found — rows without a name will be skipped.');
    return {
      kind: 'students',
      headers: rawHeaders,
      warnings,
      rows: body.map((row) => ({
        studentNo: cell(row, idxStudentNo),
        fullName: cell(row, idxName),
        email: cell(row, idxEmail),
        course: cell(row, idxCourse),
        yearLevel: cell(row, idxYear),
      })),
    };
  }

  // ---- LONG layout: one row per candidate, a Position column naming the race.
  if (idxPosition >= 0 && idxName >= 0 && idxPosition !== idxName) {
    const groups = new Map();
    for (const row of body) {
      const variable = cell(row, idxPosition);
      const fullName = cell(row, idxName);
      if (!variable && !fullName) continue;
      const key = norm.nameKey(variable) || variable;
      if (!groups.has(key)) groups.set(key, { variable, label: labelForVariable(variable), seats: 1, runners: [] });
      const group = groups.get(key);
      if (idxSeats >= 0) group.seats = Number(cell(row, idxSeats)) || group.seats;
      if (!fullName) continue;
      group.runners.push({
        fullName,
        course: cell(row, idxCourse),
        yearLevel: cell(row, idxYear),
        partylist: cell(row, idxParty),
        description: cell(row, idxDesc),
        photo: cell(row, idxPhoto),
      });
    }
    return finishBallot([...groups.values()], rawHeaders, warnings, 'long');
  }

  const idxTitle = pick(headers, FIELDS.title);
  if (idxTitle >= 0) {
    return {
      kind: 'positions',
      headers: rawHeaders,
      warnings,
      rows: body.map((row) => ({
        title: cell(row, idxTitle),
        description: cell(row, idxDesc),
        seats: Number(cell(row, idxSeats)) || 1,
      })),
    };
  }

  // A half-recognised student sheet must not be silently reinterpreted as
  // positions -- say what is missing instead of guessing.
  if (idxStudentNo >= 0 || idxEmail >= 0) {
    throw students.httpError(
      400,
      idxEmail < 0
        ? 'This looks like a student list but has no Email column. Add one (e.g. "School Email") and upload again.'
        : 'This looks like a student list but has no Student No column. Add one (e.g. "Student ID Number") and upload again.'
    );
  }

  // ---- WIDE layout: each HEADER is a position variable, each column its
  // candidates. This is the shape you get from transforming a roster in Excel.
  const knownFieldHeaders = headers.filter((h) => h && Object.values(FIELDS).some((names) => names.includes(h)));
  if (knownFieldHeaders.length) {
    throw students.httpError(
      400,
      `Could not tell what this CSV contains. It has recognised column(s) (${knownFieldHeaders.join(', ')}) but not a complete set. ` +
        'Use (Student No + Email) for voters, (Position + Name) for candidates, or make every header a position name.'
    );
  }

  const named = rawHeaders.map((h, i) => ({ h, i })).filter((c) => c.h);
  if (!named.length) throw students.httpError(400, 'That CSV has no column headers to read positions from.');

  const groups = named.map(({ h, i }) => ({
    variable: h,
    label: labelForVariable(h),
    seats: 1,
    runners: body
      .map((row) => cell(row, i))
      .filter(Boolean)
      .map((fullName) => ({ fullName, course: '', yearLevel: '', partylist: '', description: '', photo: '' })),
  }));

  const empty = groups.filter((g) => !g.runners.length).map((g) => g.variable);
  if (empty.length) warnings.push(`No candidates found under: ${empty.join(', ')}. Those positions will be created empty.`);
  warnings.push('Read as a wide sheet: every column header is a position, every cell below it a candidate.');

  return finishBallot(groups, rawHeaders, warnings, 'wide');
}

/** Shared shaping + duplicate-name warnings for both layouts. */
function finishBallot(groups, rawHeaders, warnings, layout) {
  const cleaned = groups.filter((g) => norm.clean(g.variable, 120));
  if (!cleaned.length) throw students.httpError(400, 'No positions could be read from that file.');
  if (cleaned.length > 64) throw students.httpError(400, `That file describes ${cleaned.length} positions, which is more than this system accepts at once.`);

  for (const group of cleaned) {
    const seen = new Set();
    const unique = [];
    for (const runner of group.runners) {
      const key = norm.nameKey(runner.fullName);
      if (!key) continue;
      if (seen.has(key)) {
        warnings.push(`"${runner.fullName}" appears twice under ${group.variable} — only the first was kept.`);
        continue;
      }
      seen.add(key);
      unique.push(runner);
    }
    group.runners = unique;
    // An existing position with the same variable or label is reported so the
    // admin knows the import will merge rather than duplicate.
    const existing =
      db.get('SELECT id, title FROM positions WHERE variable_name = ? COLLATE NOCASE', group.variable) ||
      db.get('SELECT id, title FROM positions WHERE title_key = ?', norm.titleKey(group.label));
    group.existingId = existing ? existing.id : null;
    group.existingTitle = existing ? existing.title : null;
    if (existing) group.label = existing.title;
  }

  return {
    kind: 'ballot',
    layout,
    headers: rawHeaders,
    warnings,
    positions: cleaned,
    total: cleaned.reduce((n, g) => n + g.runners.length, 0),
    positionCount: cleaned.length,
  };
}

/* ------------------------------------------------------------------ *
 * Applying an import
 * ------------------------------------------------------------------ */
function applyStudents(rows) {
  const report = { created: 0, updated: 0, skipped: 0, details: [] };
  db.tx(() => {
    for (const row of rows) {
      const outcome = students.upsertImported(row);
      report[outcome.status] = (report[outcome.status] || 0) + 1;
      if (outcome.status === 'skipped') report.details.push(`${row.studentNo || row.email || '(blank row)'} — ${outcome.reason}`);
    }
  });
  db.audit(AUDIT.IMPORT, 'admin', 'students', report);
  return report;
}

function applyPositions(rows) {
  const report = { created: 0, skipped: 0, details: [] };
  for (const row of rows) {
    const title = norm.clean(row.title, 120);
    if (!title) {
      report.skipped++;
      continue;
    }
    try {
      ballot.createPosition({ title, description: row.description || '', maxChoices: row.seats || 1 });
      report.created++;
    } catch (err) {
      report.skipped++;
      report.details.push(`${title} — ${err.message}`);
    }
  }
  db.audit(AUDIT.IMPORT, 'admin', 'positions', report);
  return report;
}

function applyRunners(rows, { createMissingPositions = true } = {}) {
  const report = { created: 0, skipped: 0, positionsCreated: 0, details: [] };
  const cache = new Map();
  for (const position of ballot.listPositions()) cache.set(norm.titleKey(position.title), position.id);

  for (const row of rows) {
    const title = norm.clean(row.position, 120);
    const name = norm.clean(row.fullName, 120);
    if (!title || !name) {
      report.skipped++;
      report.details.push(`${name || title || '(blank row)'} — missing position or name`);
      continue;
    }
    let positionId = cache.get(norm.titleKey(title));
    if (!positionId) {
      if (!createMissingPositions) {
        report.skipped++;
        report.details.push(`${name} — position "${title}" does not exist`);
        continue;
      }
      try {
        const created = ballot.createPosition({ title });
        positionId = created.id;
        cache.set(norm.titleKey(title), positionId);
        report.positionsCreated++;
      } catch (err) {
        report.skipped++;
        report.details.push(`${title} — ${err.message}`);
        continue;
      }
    }
    try {
      ballot.createRunner({
        positionId,
        fullName: name,
        course: row.course,
        yearLevel: row.yearLevel,
        partylist: row.partylist,
        description: row.description,
        photo: row.photo,
      });
      report.created++;
    } catch (err) {
      report.skipped++;
      report.details.push(`${name} — ${err.message}`);
    }
  }
  db.audit(AUDIT.IMPORT, 'admin', 'runners', report);
  return report;
}

/**
 * Create positions from the admin-confirmed variable -> label mapping, then
 * fill each with its candidates.
 *
 * `positions` is the preview structure after the admin has edited the labels:
 *   [{ variable, label, seats, include, runners: [{fullName, course, ...}] }]
 */
function applyBallot(positionGroups) {
  const report = {
    positionsCreated: 0,
    positionsMatched: 0,
    runnersCreated: 0,
    skipped: 0,
    details: [],
    mapping: [],
  };

  // Everything lands in one transaction: a half-imported ballot is worse than
  // no import at all.
  db.tx(() => {
    for (const group of positionGroups) {
      if (group.include === false) continue;

      const variable = norm.clean(group.variable, 120);
      const label = norm.clean(group.label, 120) || labelForVariable(variable);
      if (!label) {
        report.skipped++;
        report.details.push(`${variable || '(blank)'} — no display label was given`);
        continue;
      }

      // Match an existing position by variable first, then by label.
      let position =
        db.get('SELECT * FROM positions WHERE variable_name = ? COLLATE NOCASE', variable) ||
        db.get('SELECT * FROM positions WHERE title_key = ?', norm.titleKey(label));

      if (position) {
        report.positionsMatched++;
        // Keep the link to the spreadsheet variable up to date.
        if (variable && position.variable_name !== variable) {
          db.run('UPDATE positions SET variable_name = ?, updated_at = ? WHERE id = ?', variable, Date.now(), position.id);
        }
      } else {
        try {
          position = ballot.createPosition({ title: label, maxChoices: group.seats || 1, variableName: variable });
          report.positionsCreated++;
        } catch (err) {
          report.skipped++;
          report.details.push(`${label} — ${err.message}`);
          continue;
        }
      }

      report.mapping.push({ variable, label: position.title, positionId: position.id });

      for (const runner of group.runners || []) {
        const fullName = norm.clean(runner.fullName, 120);
        if (!fullName) continue;
        try {
          ballot.createRunner({
            positionId: position.id,
            fullName,
            course: runner.course,
            yearLevel: runner.yearLevel,
            partylist: runner.partylist,
            description: runner.description,
            photo: runner.photo,
          });
          report.runnersCreated++;
        } catch (err) {
          report.skipped++;
          report.details.push(`${fullName} (${position.title}) — ${err.message}`);
        }
      }
    }
  });

  db.audit(AUDIT.IMPORT, 'admin', 'ballot', {
    positionsCreated: report.positionsCreated,
    positionsMatched: report.positionsMatched,
    runnersCreated: report.runnersCreated,
    mapping: report.mapping,
  });
  return report;
}

function apply(kind, rows, options = {}) {
  if (kind === 'students') return applyStudents(rows);
  if (kind === 'positions') return applyPositions(rows);
  if (kind === 'runners') return applyRunners(rows, options);
  if (kind === 'ballot') return applyBallot(rows);
  throw students.httpError(400, `Unknown import kind "${kind}".`);
}

/* ------------------------------------------------------------------ *
 * Loading an existing .db file
 * ------------------------------------------------------------------ */
const REQUIRED_TABLES = ['students', 'positions', 'runners', 'votes', 'settings'];

/** Peek inside an uploaded SQLite file without committing to it. */
function inspectDatabase(filePath) {
  let probe;
  try {
    probe = new DatabaseSync(filePath, { readOnly: true });
  } catch (err) {
    throw students.httpError(400, 'That file could not be opened as a SQLite database.');
  }
  try {
    const tables = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((row) => row.name);
    const missing = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    if (missing.length) {
      throw students.httpError(400, `That database is missing required table(s): ${missing.join(', ')}.`);
    }
    const counts = {};
    for (const table of tables) {
      try {
        counts[table] = probe.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
      } catch {
        counts[table] = null;
      }
    }
    return { tables, counts };
  } finally {
    probe.close();
  }
}

/**
 * Replace the live database with an uploaded one. The current database is backed
 * up first — "load instead" must never mean "lose what was there".
 */
function replaceDatabase(filePath) {
  const summary = inspectDatabase(filePath);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(BACKUP_DIR, `pre-restore-${stamp}.db`);

  db.conn().exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(DB_FILE, backupPath);
  db.conn().close();

  // WAL/SHM belong to the old database — drop them before swapping the file in.
  for (const suffix of ['-wal', '-shm']) {
    try {
      fs.unlinkSync(DB_FILE + suffix);
    } catch {
      /* not present */
    }
  }
  fs.copyFileSync(filePath, DB_FILE);
  db.open();
  students.primeFilters();

  // The uploaded database brought its own settings table, which may hold a PIN
  // hash from another machine — or none at all. Re-assert the PIN that is
  // actually printed in this terminal, so a restore can never lock the host out.
  const security = require('./security');
  security.ensurePin({});

  db.audit(AUDIT.IMPORT | AUDIT.ADMIN, 'admin', 'database:replaced', { backupPath, summary });
  return { summary, backupPath };
}

module.exports = { parseCsv, classify, apply, applyStudents, applyPositions, applyRunners, applyBallot, labelForVariable, inspectDatabase, replaceDatabase };
