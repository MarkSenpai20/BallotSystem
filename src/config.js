'use strict';
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const PUBLIC_DIR = path.join(ROOT, 'public');

for (const dir of [DATA_DIR, UPLOAD_DIR, BACKUP_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

/**
 * Port from `--port 3001` / `--port=3001`, else the PORT env var, else 3000.
 *
 * The CLI flag exists because `PORT=3001 npm start` is bash-only: on Windows
 * PowerShell and cmd it fails outright, and this system is run from a Windows
 * laptop as often as not.
 */
function resolvePort() {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = arg.startsWith('--port=') ? arg.slice('--port='.length) : arg === '--port' ? argv[i + 1] : null;
    if (value == null) continue;
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`
  "${value}" is not a valid port. Use a number between 1 and 65535, e.g. --port 3001
`);
      process.exit(1);
    }
    return port;
  }
  const fromEnv = Number(process.env.PORT);
  return Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : 3000;
}

module.exports = {
  ROOT,
  DATA_DIR,
  UPLOAD_DIR,
  BACKUP_DIR,
  PUBLIC_DIR,
  DB_FILE: path.join(DATA_DIR, 'ballot.db'),
  PIN_FILE: path.join(DATA_DIR, 'admin-pin.txt'),
  SECRET_FILE: path.join(DATA_DIR, 'secret.key'),
  PORT: resolvePort(),

  /** Voter sessions survive a closed laptop overnight. */
  VOTER_SESSION_MS: 12 * 60 * 60 * 1000,
  /** Admin sessions survive a refresh and a long setup afternoon. */
  ADMIN_SESSION_MS: 12 * 60 * 60 * 1000,
  /** A voter with no socket for this long is shown as "Away". */
  AWAY_AFTER_MS: 20 * 1000,
  /** Kiosk auto-reset after a completed ballot. */
  STATION_RESET_MS: 25 * 1000,

  MAX_UPLOAD_BYTES: 4 * 1024 * 1024,
  MAX_IMPORT_BYTES: 32 * 1024 * 1024,

  DEFAULT_SETTINGS: {
    system_title: 'STI Voting System',
    system_subtitle: 'Student Council Elections',
    logo_path: '',
    ballot_state: '32', // BALLOT.DRAFT
    require_email_rule: '1',
    allow_self_register: '1',
    // Off by default: the brief specified no abstain option. Admin-togglable per event.
    allow_abstain: '0',
    results_visible: '0',
  },
};
