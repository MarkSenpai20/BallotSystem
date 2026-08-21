'use strict';
/**
 * flags.js — every bit constant in the system, in one place.
 *
 * Each group is a 32-bit mask stored in a single INTEGER column. Adding a state
 * never means adding a column: it means claiming the next free bit.
 */

/* ---- Ballot state machine (settings.ballot_state) ------------------ */
const BALLOT = {
  IDLE: 0,
  OPEN: 1 << 0, //  1  accepting votes
  PAUSED: 1 << 1, //  2  temporarily halted, sessions stay alive
  CLOSED: 1 << 2, //  4  finished
  LOCKED: 1 << 3, //  8  no further mutation of positions/runners
  RESULTS: 1 << 4, // 16  results visible to admin dashboard
  DRAFT: 1 << 5, // 32  setup in progress, or returned to setup
  CANCELLED: 1 << 6, // 64  the last run was abandoned by the admin
};

/**
 * Voting is allowed only when OPEN is on and every blocking bit is off.
 * LOCKED is deliberately NOT here: it freezes the candidate list while voting
 * is live, which is the opposite of blocking votes.
 */
const BALLOT_BLOCKING = BALLOT.PAUSED | BALLOT.CLOSED;

/* ---- Account state (students.flags) -------------------------------- */
const ACCOUNT = {
  NONE: 0,
  ACTIVE: 1 << 0, //   1  may log in
  EMAIL_OK: 1 << 1, //   2  email matched an admin-approved format at registration
  VOTED_ANY: 1 << 2, //   4  has cast at least one vote
  VOTED_ALL: 1 << 3, //   8  ballot fully submitted — terminal, can never vote again
  SUSPENDED: 1 << 4, //  16  blocked by admin
  IMPORTED: 1 << 5, //  32  created by CSV/DB import rather than self-registration
  PASSWORD_SET: 1 << 6, //  64  has a usable password hash
  FLAGGED: 1 << 7, // 128  integrity warning raised on this account
};

/* ---- Positions (positions.flags) ----------------------------------- */
const POSITION = {
  ACTIVE: 1 << 0, // 1  appears on the ballot
  LOCKED: 1 << 1, // 2  cannot be edited (set once voting opens)
};

/* ---- Runners (runners.flags) --------------------------------------- */
const RUNNER = {
  ACTIVE: 1 << 0, // 1  appears on the ballot
  WITHDRAWN: 1 << 1, // 2  kept for the record, not votable
};

/* ---- Live presence (in-memory + sessions.flags) -------------------- */
const PRESENCE = {
  OFFLINE: 0,
  ONLINE: 1 << 0, //  1  socket connected
  AWAY: 1 << 1, //  2  socket dropped / tab hidden, session still valid
  VOTING: 1 << 2, //  4  on the ballot screen with selections in progress
  REVIEWING: 1 << 3, //  8  on the confirmation screen
  SUBMITTED: 1 << 4, // 16  finished
};

/* ---- Session kinds (sessions.flags) -------------------------------- */
const SESSION = {
  VOTER: 1 << 0,
  ADMIN: 1 << 1,
  REVOKED: 1 << 2,
  REMEMBER: 1 << 3,
};

/* ---- Audit log (audit.event_flags) --------------------------------- */
const AUDIT = {
  AUTH: 1 << 0,
  REGISTER: 1 << 1,
  VOTE: 1 << 2,
  ADMIN: 1 << 3,
  STATE: 1 << 4,
  IMPORT: 1 << 5,
  EXPORT: 1 << 6,
  SECURITY: 1 << 7,
  ERROR: 1 << 8,
};

/* ---- Export composition (one request, many artifacts) -------------- */
const EXPORT = {
  CSV: 1 << 0,
  SQL: 1 << 1,
  XLSX: 1 << 2,
  CHARTS: 1 << 3,
  ALL: (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3),
};

/* ---- Admin capabilities (room for multiple admin levels later) ----- */
const CAP = {
  MANAGE_POSITIONS: 1 << 0,
  MANAGE_RUNNERS: 1 << 1,
  CONTROL_BALLOT: 1 << 2,
  IMPORT_DATA: 1 << 3,
  EXPORT_DATA: 1 << 4,
  MANAGE_BRANDING: 1 << 5,
  MANAGE_STUDENTS: 1 << 6,
  FULL: (1 << 7) - 1,
};

module.exports = { BALLOT, BALLOT_BLOCKING, ACCOUNT, POSITION, RUNNER, PRESENCE, SESSION, AUDIT, EXPORT, CAP };
