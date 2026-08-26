'use strict';
/**
 * db.js — local SQL database (SQLite file at data/ballot.db).
 *
 * Uses Node's built-in `node:sqlite` driver, so there is no native build step and
 * the file is a plain .db you can open in VS Code (SQLite Viewer / SQLTools) or
 * any SQLite client.
 *
 * Durability contract: every write happens inside a transaction, WAL is on, and
 * the process installs no in-memory-only state that a crash could lose. Restart
 * the server and the election continues exactly where it stopped.
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { DB_FILE, BACKUP_DIR, DEFAULT_SETTINGS } = require('./config');

let db = null;

function open(file = DB_FILE) {
  txDepth = 0;
  db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  migrate();
  return db;
}

function conn() {
  if (!db) open();
  return db;
}

/* ------------------------------------------------------------------ *
 * Schema
 * ------------------------------------------------------------------ */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS students (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  student_no    TEXT    NOT NULL,
  student_key   TEXT    NOT NULL,
  email         TEXT    NOT NULL,
  email_key     TEXT    NOT NULL,
  full_name     TEXT    NOT NULL,
  password_hash TEXT,
  avatar        TEXT    NOT NULL DEFAULT '',
  course        TEXT    NOT NULL DEFAULT '',
  year_level    TEXT    NOT NULL DEFAULT '',
  theme         TEXT    NOT NULL DEFAULT 'light',
  flags         INTEGER NOT NULL DEFAULT 0,
  voted_mask    TEXT    NOT NULL DEFAULT '00',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL DEFAULT 0
);
-- The two hard guarantees against duplicate accounts. Normalised keys mean
-- "2025-0001", "20250001" and "  20250001 " cannot become three accounts.
CREATE UNIQUE INDEX IF NOT EXISTS ux_students_student_key ON students(student_key);
CREATE UNIQUE INDEX IF NOT EXISTS ux_students_email_key   ON students(email_key);

CREATE TABLE IF NOT EXISTS positions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT    NOT NULL,
  title_key   TEXT    NOT NULL,
  description TEXT    NOT NULL DEFAULT '',
  bit_index   INTEGER NOT NULL,
  variable_name TEXT  NOT NULL DEFAULT '',
  max_choices INTEGER NOT NULL DEFAULT 1,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  flags       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_positions_title_key ON positions(title_key);
-- bit_index is permanent: a deleted position never releases its bit, so an old
-- voted_mask can never be reinterpreted as a different position.
CREATE UNIQUE INDEX IF NOT EXISTS ux_positions_bit ON positions(bit_index);

CREATE TABLE IF NOT EXISTS runners (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  position_id INTEGER NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  full_name   TEXT    NOT NULL,
  name_key    TEXT    NOT NULL,
  course      TEXT    NOT NULL DEFAULT '',
  year_level  TEXT    NOT NULL DEFAULT '',
  partylist   TEXT    NOT NULL DEFAULT '',
  description TEXT    NOT NULL DEFAULT '',
  photo       TEXT    NOT NULL DEFAULT '',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  flags       INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_runners_pos_name ON runners(position_id, name_key);

CREATE TABLE IF NOT EXISTS votes (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id  INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  position_id INTEGER NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  runner_id   INTEGER NOT NULL REFERENCES runners(id) ON DELETE CASCADE,
  cast_at     INTEGER NOT NULL,
  receipt     TEXT    NOT NULL DEFAULT '',
  prev_hash   TEXT    NOT NULL DEFAULT '',
  hash        TEXT    NOT NULL DEFAULT ''
);
-- A student can never hold two votes for the same runner, and (single-seat
-- positions aside) the bitmask blocks a second submission for a position.
CREATE UNIQUE INDEX IF NOT EXISTS ux_votes_student_runner ON votes(student_id, runner_id);
CREATE INDEX IF NOT EXISTS ix_votes_position ON votes(position_id);
CREATE INDEX IF NOT EXISTS ix_votes_student  ON votes(student_id);

-- An abstention is a DECISION, not a missing row. Recording it explicitly is what
-- lets the position's bit still be set in voted_mask: a voter who abstains has
-- finished that race and cannot come back to vote in it later.
CREATE TABLE IF NOT EXISTS abstentions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id  INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  position_id INTEGER NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  cast_at     INTEGER NOT NULL,
  receipt     TEXT    NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_abstentions_student_position ON abstentions(student_id, position_id);
CREATE INDEX IF NOT EXISTS ix_abstentions_position ON abstentions(position_id);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  kind         INTEGER NOT NULL,
  student_id   INTEGER REFERENCES students(id) ON DELETE CASCADE,
  label        TEXT    NOT NULL DEFAULT '',
  flags        INTEGER NOT NULL DEFAULT 0,
  data         TEXT    NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_sessions_student ON sessions(student_id);

-- Refresh / accidental-close recovery: in-progress selections live in SQL,
-- not only in the browser, so a different device can resume the same ballot.
CREATE TABLE IF NOT EXISTS drafts (
  student_id INTEGER PRIMARY KEY REFERENCES students(id) ON DELETE CASCADE,
  payload    TEXT    NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

-- Same idea for the admin console: half-typed forms, open tab, scroll position.
CREATE TABLE IF NOT EXISTS admin_state (
  key        TEXT PRIMARY KEY,
  payload    TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_rules (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  label      TEXT    NOT NULL,
  tokens     TEXT    NOT NULL DEFAULT '[]',
  notation   TEXT    NOT NULL DEFAULT '',
  pattern    TEXT    NOT NULL,
  sample     TEXT    NOT NULL DEFAULT '',
  flags      INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          INTEGER NOT NULL,
  event_flags INTEGER NOT NULL DEFAULT 0,
  actor       TEXT    NOT NULL DEFAULT '',
  subject     TEXT    NOT NULL DEFAULT '',
  detail      TEXT    NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_audit_at ON audit(at);
`;

/**
 * Add a column to an existing table if it is missing. CREATE TABLE IF NOT EXISTS
 * cannot evolve a table that already exists, so schema additions land here and
 * databases created by earlier versions upgrade themselves on first open.
 */
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

function migrate() {
  db.exec(SCHEMA);

  // v2: positions remember the raw header/value they were imported from, so a
  // re-import of the same spreadsheet maps onto the same positions and the
  // admin can see which CSV variable produced which ballot label.
  ensureColumn('positions', 'variable_name', "TEXT NOT NULL DEFAULT ''");

  // v3: email rules remember the notation the admin typed
  //     (e.g. string.decimal(6)@laoag.sti.edu.ph) so it comes back editable.
  ensureColumn('email_rules', 'notation', "TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE INDEX IF NOT EXISTS ix_positions_variable ON positions(variable_name)");

  const now = Date.now();
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key, value, updated_at) VALUES (?, ?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, String(v), now);
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */
function all(sql, ...params) {
  return conn().prepare(sql).all(...params);
}

function get(sql, ...params) {
  return conn().prepare(sql).get(...params);
}

function run(sql, ...params) {
  const r = conn().prepare(sql).run(...params);
  return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
}

let txDepth = 0;
let savepointSeq = 0;

/**
 * Run `fn` inside a transaction; roll back on any throw.
 *
 * Reentrant: SQLite has no nested BEGIN, so an inner tx() opens a SAVEPOINT
 * instead. This matters because service helpers (createPosition, which claims a
 * bit index atomically) are called both on their own AND from batch importers
 * that need the whole batch to be all-or-nothing.
 */
function tx(fn) {
  const c = conn();

  if (txDepth > 0) {
    const name = `sp_${++savepointSeq}`;
    c.exec(`SAVEPOINT ${name}`);
    txDepth += 1;
    try {
      const out = fn();
      c.exec(`RELEASE ${name}`);
      return out;
    } catch (err) {
      try {
        c.exec(`ROLLBACK TO ${name}`);
        c.exec(`RELEASE ${name}`);
      } catch {
        /* outer rollback will finish the job */
      }
      throw err;
    } finally {
      txDepth -= 1;
    }
  }

  c.exec('BEGIN IMMEDIATE');
  txDepth = 1;
  try {
    const out = fn();
    c.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      c.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  } finally {
    txDepth = 0;
  }
}

/** True while a transaction (or savepoint) is open on this connection. */
function inTransaction() {
  return txDepth > 0;
}

/* ---- settings ------------------------------------------------------ */
function getSetting(key, fallback = null) {
  const row = get('SELECT value FROM settings WHERE key = ?', key);
  return row ? row.value : fallback;
}

function setSetting(key, value) {
  run(
    `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    String(value),
    Date.now()
  );
}

function allSettings() {
  const out = {};
  for (const row of all('SELECT key, value FROM settings')) out[row.key] = row.value;
  return out;
}

/* ---- audit --------------------------------------------------------- */
function audit(eventFlags, actor, subject, detail) {
  run('INSERT INTO audit(at, event_flags, actor, subject, detail) VALUES (?, ?, ?, ?, ?)', Date.now(), eventFlags | 0, String(actor || ''), String(subject || ''), typeof detail === 'string' ? detail : JSON.stringify(detail || {}));
}

/* ---- backups ------------------------------------------------------- */
function backup(tag = 'manual') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(BACKUP_DIR, `ballot-${tag}-${stamp}.db`);
  // Checkpoint the WAL so the copied file is complete on its own.
  conn().exec('PRAGMA wal_checkpoint(TRUNCATE)');
  fs.copyFileSync(DB_FILE, target);
  return target;
}

module.exports = { open, conn, all, get, run, tx, inTransaction, getSetting, setSetting, allSettings, audit, backup, ensureColumn, SCHEMA };
