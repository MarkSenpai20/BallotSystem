'use strict';
/**
 * realtime.js — live roster and ballot-state push over Socket.IO.
 *
 * Presence is a bitmask per student (ONLINE / AWAY / VOTING / REVIEWING /
 * SUBMITTED). A dropped socket does NOT remove a voter from the roster: they
 * flip to AWAY and reconnect into the same server-side session.
 */
const { Server } = require('socket.io');
const bits = require('./bitwise');
const db = require('./db');
const security = require('./security');
const ballot = require('./services/ballot');
const students = require('./services/students');
const { PRESENCE, SESSION, ACCOUNT } = require('./flags');
const { AWAY_AFTER_MS } = require('./config');

let io = null;
/** studentId -> { flags, sockets:Set<string>, lastSeen:number, name, studentNo } */
const roster = new Map();
let adminCount = 0;

function presenceEntry(studentId) {
  let entry = roster.get(studentId);
  if (!entry) {
    const row = students.getById(studentId);
    if (!row) return null;
    entry = {
      studentId,
      studentNo: row.student_no,
      name: row.full_name,
      avatar: row.avatar || '',
      flags: PRESENCE.OFFLINE,
      sockets: new Set(),
      lastSeen: Date.now(),
    };
    roster.set(studentId, entry);
  }
  return entry;
}

function rosterSnapshot() {
  const now = Date.now();
  const rows = db.all('SELECT id, student_no, full_name, avatar, flags, voted_mask, last_seen_at FROM students ORDER BY full_name COLLATE NOCASE');
  return rows.map((row) => {
    const live = roster.get(row.id);
    let presence = live ? live.flags : PRESENCE.OFFLINE;
    // A voter with no socket for a while is "Away", not gone.
    if (live && live.sockets.size === 0 && now - live.lastSeen > AWAY_AFTER_MS) {
      presence = bits.add(bits.remove(presence, PRESENCE.ONLINE), PRESENCE.AWAY);
    }
    if (bits.has(row.flags, ACCOUNT.VOTED_ALL)) presence = bits.add(presence, PRESENCE.SUBMITTED);
    const mask = new bits.BitMask(row.voted_mask);
    return {
      id: row.id,
      studentNo: row.student_no,
      name: row.full_name,
      avatar: row.avatar || '',
      presence,
      presenceNames: bits.describe(presence, PRESENCE),
      online: bits.has(presence, PRESENCE.ONLINE),
      away: bits.has(presence, PRESENCE.AWAY),
      submitted: bits.has(row.flags, ACCOUNT.VOTED_ALL),
      partial: bits.has(row.flags, ACCOUNT.VOTED_ANY) && !bits.has(row.flags, ACCOUNT.VOTED_ALL),
      suspended: bits.has(row.flags, ACCOUNT.SUSPENDED),
      positionsVoted: mask.count(),
      lastSeen: live ? live.lastSeen : row.last_seen_at,
    };
  });
}

function pushRoster() {
  if (!io) return;
  io.to('admins').emit('roster', { roster: rosterSnapshot(), turnout: ballot.turnout(), admins: adminCount });
}

function pushState() {
  if (!io) return;
  const state = ballot.stateInfo();
  io.emit('state', state);
  io.to('admins').emit('results', { results: ballot.results(), turnout: ballot.turnout() });
}

function pushResults() {
  if (!io) return;
  io.to('admins').emit('results', { results: ballot.results(), turnout: ballot.turnout() });
  pushRoster();
}

/**
 * Votes were cleared by the admin. Voters sitting on the receipt screen must be
 * put back on a fresh ballot, otherwise "clear votes" does not actually reset a
 * test run -- every station would still be showing "your ballot has been cast".
 * @param {number[]|null} studentIds  null = everyone
 */
function pushVotesReset(studentIds = null) {
  if (!io) return;
  const payload = { all: !studentIds };
  if (!studentIds) {
    io.to('voters').emit('votes:reset', payload);
  } else {
    const wanted = new Set(studentIds);
    for (const socket of io.sockets.sockets.values()) {
      if (socket.data.studentId && wanted.has(socket.data.studentId)) socket.emit('votes:reset', payload);
    }
  }
  for (const id of studentIds || roster.keys()) {
    const entry = roster.get(id);
    if (entry) entry.flags = bits.remove(entry.flags, PRESENCE.SUBMITTED | PRESENCE.REVIEWING);
  }
  pushResults();
}

/** Ballot structure changed — voters holding an open ballot must reload it. */
function pushBallotChanged() {
  if (!io) return;
  io.to('voters').emit('ballot:changed', {});
  pushRoster();
}

function attach(server) {
  io = new Server(server, {
    // Long enough that a phone locking the screen is a blip, not a logout.
    pingTimeout: 25000,
    pingInterval: 10000,
    connectionStateRecovery: { maxDisconnectionDuration: 2 * 60 * 1000, skipMiddlewares: false },
  });

  io.use((socket, next) => {
    const cookies = security.parseCookies(socket.request);
    const voterId = security.unsignCookie(cookies[security.COOKIE_VOTER]);
    const adminId = security.unsignCookie(cookies[security.COOKIE_ADMIN]);

    const voterSession = voterId ? security.readSession(voterId) : null;
    if (voterSession && bits.has(voterSession.kind, SESSION.VOTER)) {
      socket.data.studentId = voterSession.student_id;
      socket.data.sessionId = voterSession.id;
    }
    const adminSession = adminId ? security.readSession(adminId) : null;
    if (adminSession && bits.has(adminSession.kind, SESSION.ADMIN)) {
      socket.data.admin = true;
      socket.data.adminSessionId = adminSession.id;
    }
    if (!socket.data.studentId && !socket.data.admin) return next(new Error('unauthorised'));
    next();
  });

  io.on('connection', (socket) => {
    if (socket.data.admin) {
      adminCount += 1;
      socket.join('admins');
      socket.emit('state', ballot.stateInfo());
      socket.emit('roster', { roster: rosterSnapshot(), turnout: ballot.turnout(), admins: adminCount });
      socket.emit('results', { results: ballot.results(), turnout: ballot.turnout() });
      pushRoster();
    }

    if (socket.data.studentId) {
      socket.join('voters');
      const entry = presenceEntry(socket.data.studentId);
      if (entry) {
        entry.sockets.add(socket.id);
        entry.lastSeen = Date.now();
        entry.flags = bits.remove(bits.add(entry.flags, PRESENCE.ONLINE), PRESENCE.AWAY);
        db.run('UPDATE students SET last_seen_at = ? WHERE id = ?', entry.lastSeen, socket.data.studentId);
      }
      socket.emit('state', ballot.stateInfo());
      pushRoster();
    }

    socket.on('presence', (payload) => {
      const entry = socket.data.studentId ? presenceEntry(socket.data.studentId) : null;
      if (!entry) return;
      entry.lastSeen = Date.now();
      entry.flags = bits.set(entry.flags, PRESENCE.VOTING, payload?.stage === 'voting');
      entry.flags = bits.set(entry.flags, PRESENCE.REVIEWING, payload?.stage === 'review');
      entry.flags = bits.set(entry.flags, PRESENCE.SUBMITTED, payload?.stage === 'done');
      pushRoster();
    });

    socket.on('heartbeat', () => {
      const entry = socket.data.studentId ? presenceEntry(socket.data.studentId) : null;
      if (entry) entry.lastSeen = Date.now();
      if (socket.data.sessionId) security.touchSession(socket.data.sessionId);
      if (socket.data.adminSessionId) security.touchSession(socket.data.adminSessionId);
    });

    socket.on('disconnect', () => {
      if (socket.data.admin) adminCount = Math.max(0, adminCount - 1);
      const entry = socket.data.studentId ? roster.get(socket.data.studentId) : null;
      if (entry) {
        entry.sockets.delete(socket.id);
        entry.lastSeen = Date.now();
        if (entry.sockets.size === 0) {
          entry.flags = bits.remove(entry.flags, PRESENCE.ONLINE);
          entry.flags = bits.add(entry.flags, PRESENCE.AWAY);
        }
      }
      pushRoster();
    });
  });

  // Re-broadcast so "Away" appears without waiting for the next event.
  setInterval(() => {
    if (adminCount > 0) pushRoster();
  }, 10000).unref();

  return io;
}

/** Force every session for a student off the air (suspend / admin reset). */
function disconnectStudent(studentId) {
  if (!io) return;
  const entry = roster.get(studentId);
  if (!entry) return;
  for (const socketId of entry.sockets) {
    io.sockets.sockets.get(socketId)?.emit('signout', { reason: 'Your session was ended by the administrator.' });
    io.sockets.sockets.get(socketId)?.disconnect(true);
  }
  roster.delete(studentId);
}

module.exports = { attach, pushRoster, pushState, pushResults, pushBallotChanged, pushVotesReset, rosterSnapshot, disconnectStudent, get io() { return io; } };
